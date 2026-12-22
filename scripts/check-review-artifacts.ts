// Coverage proves complete delivery to a direct detector child reading under the settled unit's label.
// It cannot prove which unit the orchestrator intended for a child.
import { createHash } from "node:crypto"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { JSON_SCHEMA, load } from "js-yaml"
import { measure, type verify } from "../src/review-payload"
import type { CandidateRequest } from "../src/review-payload"
import { fitReview } from "../src/review-fit"
import { createPersistExecutor, localReviewNamespace, read_document, type ReviewPersistFs } from "../src/review-persist"
import { parseReviewMarker } from "../src/review-pr"
import { readSessionStore, type StoredSession } from "./session-store"
import { isLightClassPath, LIGHT_REVIEW_DIRECTORY } from "../src/review-storage-class"
import { buildFixedDenyPolicies, isFixedDenied } from "../src/fixed-denies"
import { reviewDocumentError, type VerdictInput } from "../src/review-verdict"
import { fullReviewPresentation } from "../src/review-presentation"
import { evaluateRules } from "../src/evaluate-rules"
import type { Rule } from "../src/v2/types"
import { classifyMutationEvidence, readMutationEvidence, type AttestationResult, type SyncCall } from "./mutation-attestation"
import { redact } from "./redact"

import { validateEvidenceIdentity, evidenceIdOf } from "../src/review-evidence-identity"
import { parseCoordinate, resolveCoordinates, type CaptureFileRecord } from "../src/review-evidence-coordinates"
import { auditPersistedReviewInput, REVIEW_INPUT_MAX_BYTES, REVIEW_INPUT_FIELDS, validateEvidenceReference, validateReviewInputFields } from "../src/review-input-schema"
import { validCoverageInput, type CoverageInput, type CoverageSuccess } from "../src/review-evidence-coverage"
import { shellProfileOf, evaluateShellProfile, isReaderShellCommand } from "../src/review-shell-profiles"
import { isUnitPlan } from "../src/review-document-shape"

type RecordValue = Record<string, unknown>
export type RowStatus = "PASS" | "FAIL" | "INFO"
type PublicCategory = "established" | "not applicable" | "call missing" | "call failed" | "order violated" | "result mismatch"
  | "state commit missing" | "not produced" | "unrecorded" | "unavailable, recorded" | "structured contradiction"
  | "evidence unavailable" | "not correlated" | "dependency failed" | "requirements not satisfied" | "invalid arguments"
type CallClass = "metadata" | "local" | "files" | "resolve" | "acquire" | "release"
type Row = { check: string; ok: boolean; code: number; detail: string; status?: RowStatus; publicDetail?: string }
type Tool = { index: number; name: string; callID: string; parentID: string; input: RecordValue; output: RecordValue; state: RecordValue; turn?: string; time?: RecordValue; line?: number }
export type { Row, Tool }
export type StateSyncMode = "on" | "off"
export type StateSyncEvidence = { expected: StateSyncMode; effective?: StateSyncMode; source: "default" | "config" | "unavailable" | "invocation" | "contract" | "terminal"; operations: StateSyncMode; prompt?: string }
export type Inputs = {
  agent?: "auto" | "light"
  model?: string
  agentModels?: Record<string, string>
  stateSync?: StateSyncMode
  historicalEvidence?: boolean
  /** head is the full-review identity; light PR runs treat it only as a pre-run hint and derive each head/base from correlated live metadata. */
  fixture: string; owner: string; repo: string; pr: string; head: string
  jsonl: string; hostlog: string; audit: string
  pluginState?: string
  intake?: "url" | "branch" | "local"; branch?: string | null; bare?: string; crossRepo?: boolean
  db?: string
}
const record = (value: unknown): RecordValue => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as RecordValue : {}
/** Host read tools truncate lines above 2,000 characters; the schema chunks values at 1,500, leaving JSON framing headroom. */
export const REVIEW_INPUT_LINE_LIMIT = 1900
const text = (value: unknown): string => typeof value === "string" ? value : ""
const json = (value: string): RecordValue => record(JSON.parse(value))
export const MODEL_REFERENCE_GRAMMAR = "provider/model[#variant]: letters, digits and `_ . : -`; the model part may also contain `/`"
export const modelReference = (value: string): boolean => /^[a-zA-Z0-9_.:-]+\/[a-zA-Z0-9_./:-]+(?:#[a-zA-Z0-9_.:-]+)?$/.exec(value)?.[0] === value
const read = (path: string): string => readFileSync(path, "utf8")
const safeRead = (path: string): string => existsSync(path) ? read(path) : ""
/** After shutdown, lstat expected leaves without reading them: only ENOENT is absent and only regular files may supply bytes.
 * Optional routes admit absence, never links/special files; consumers fail their own artifact or cleanup row on invalid leaves. */
export function artifactLeaf(path: string): "absent" | "file" | "invalid" {
  try { return lstatSync(path).isFile() ? "file" : "invalid" }
  catch (error) { return record(error).code === "ENOENT" ? "absent" : "invalid" }
}
const absentLeaf = (path: string): boolean => artifactLeaf(path) === "absent"
const regularLeaf = (path: string): boolean => artifactLeaf(path) === "file"
const lines = (value: string): string[] => value.split(/\r?\n/).filter(line => line.trim())
function canonicalLocator(path: string, base = process.cwd()): string {
  if (path.length > 4_096) throw new Error("path exceeds 4096 UTF-16 code units")
  let current = resolve(base, path)
  const suffix: string[] = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return resolve(base, path)
    suffix.push(basename(current)); current = parent
  }
  return resolve(realpathSync(current), ...suffix.reverse())
}

// Recorded relative paths use their execution directory; CLI-derived targets retain process-CWD semantics.
function sameLocator(value: unknown, expected: string, base = process.cwd()): boolean {
  try { return typeof value === "string" && Boolean(value) && canonicalLocator(value, base) === canonicalLocator(expected) } catch { return false }
}

function sameLocalRemote(value: string, expected: string, base: string): boolean {
  return !/^[^/]*:/.test(value) && sameLocator(value, expected, base)
}

function canonicalReviewRoot(root: string, fixture: string): string {
  if (root.length > 4_096) throw new Error("path exceeds 4096 UTF-16 code units")
  const absolute = resolve(root)
  for (let index = absolute.indexOf("/.corvus/"); index >= 0; index = absolute.indexOf("/.corvus/", index + 1)) {
    if (sameLocator(absolute.slice(0, index), fixture)) return join(fixture, absolute.slice(index + 1))
  }
  return canonicalLocator(root)
}
export const denied = (value: string): boolean => /permission denied|subagent denied|permission.*reject|not allowed|denied.*permission|rule which prevents you from using this specific tool call/i.test(value)
const shell = (tool: Tool): boolean => ["bash", "shell"].includes(tool.name)
const publicToolName = (name: string) => /^(?:corvus_review_(?:pr|sync|persist|payload|lock|post|verdict|worktree)|read|glob|grep|bash|shell|task|subagent|question|skill|patch|edit|write|apply_patch)$/.test(name) ? name : "other-tool"
const publicIdentifier = (value: string) => /^(?:ses|call|toolu|msg|prt|tool|part|turn|req|request)_[A-Za-z0-9_-]{1,160}$/.test(value) ? value : "unavailable"
const toolLocation = (tool: Tool) => `session=${publicIdentifier(tool.parentID)}; call=${publicIdentifier(tool.callID)}; ${tool.line ? `jsonl line=${tool.line}` : `stored part=${tool.index}`}; tool=${publicToolName(tool.name)}; op=${/^(?:metadata|head|files|diff|reviews|checks|identity|config|repo|find|local|resolve|pull|push|measure|freeze|preview|acquire|release|status|write_document|write_input|write_meta|write_candidate|read_document|write_facts|read_facts|begin|append|finalize|abort|compute|locate|create|remove)$/.test(text(tool.input.op)) ? tool.input.op : "none"}`
const spawnedShell = (tool: Tool): boolean => shell(tool) && (tool.state.status === "completed"
  || typeof record(tool.state.metadata).exit === "number" || Boolean(text(record(tool.state.metadata).shellID)))
const writer = (tool: Tool): boolean => ["task", "subagent"].includes(tool.name)
  && (tool.input.subagent_type ?? tool.input.agent) === "pr-comment-writer"
/** The driver and audit share this trusted LOCAL setting verbatim. */
export function stateSyncInvocation(mode: StateSyncMode): string {
  if (mode !== "on" && mode !== "off") throw new Error("--state-sync must be on or off")
  return `Trusted invocation setting: state_sync=${mode === "on" ? "true" : "false"}.`
}

export function matchStateSyncInvocation(value: string): StateSyncMode | undefined {
  const matches = value.split(/\r?\n/).map(line => line.trim()).flatMap(line =>
    (["on", "off"] as const).filter(mode => line === stateSyncInvocation(mode)))
  return matches.length === 1 ? matches[0] : undefined
}

function recordedBase(input: Pick<Inputs, "fixture">): string {
  const base = safeRead(join(dirname(input.fixture), "base-sha")).trim()
  return /^[a-f0-9]{40}$/.test(base) ? base : ""
}

function invocationPrompts(input: Inputs, events: RecordValue[], parentID: string): { texts: string[]; source: string } {
  const texts: string[] = []
  const event = events.find(event => (text(event.sessionID) || text(record(event.part).sessionID)) === parentID
    && (event.type === "user" || event.role === "user" || record(event.part).role === "user"))
  let db: Database | undefined
  try {
    if (input.db && existsSync(input.db)) {
      db = new Database(input.db, { readonly: true })
      const row = db.query("select data from session_message where session_id = ? and type = 'user' order by seq, id limit 1").get(parentID) as { data: string } | null
      if (row) {
        texts.push(text(json(row.data).text))
        if (event) texts.push(text(record(event.part).text) || text(event.text))
      }
    }
  } catch {} finally { db?.close() }
  return { texts, source: texts.length ? "stored user prompt checked" : "stored user prompt unavailable" }
}

const syncOperation = (tool: Tool): boolean => tool.name === "corvus_review_sync" && ["pull", "push"].includes(text(tool.input.op))
type SyncSetting = { effective?: StateSyncMode; source: StateSyncEvidence["source"]; problem?: string; prompt?: string }

function toolAttempts(tools: Tool[], stored: Tool[], predicate: (tool: Tool) => boolean): Tool[] {
  return [...tools.filter(predicate), ...stored.filter(tool => predicate(tool) && !tools.some(other => other.parentID === tool.parentID
    && other.callID === tool.callID && storedToolEvidence(other, stored, tool.parentID).kind === "matched"))]
}

function effectiveSyncSetting(input: Inputs, events: RecordValue[], tools: Tool[], stored: Tool[], parentID: string): SyncSetting {
  if (input.agent === "light") return { effective: "off", source: "contract" }
  if (input.intake === "local") {
    const prompt = invocationPrompts(input, events, parentID)
    const modes = prompt.texts.map(matchStateSyncInvocation)
    return modes.length > 0 && modes[0] && modes.every(mode => mode === modes[0])
      ? { effective: modes[0], source: "invocation", prompt: prompt.source }
      : { effective: "off", source: "default", prompt: prompt.source }
  }
  const configs = toolAttempts(tools, stored, tool => tool.name === "corvus_review_pr" && tool.input.op === "config")
  const metadata = tools.findLast(tool => tool.name === "corvus_review_pr" && tool.input.op === "metadata")
  if (!configs.length && !stored.some(tool => tool.name === "corvus_review_pr" && tool.input.op === "config")
    && ![...tools, ...stored].some(tool => tool.name.startsWith("corvus_review_") && tool.name !== "corvus_review_pr"
      || ["task", "subagent"].includes(tool.name))
    && isTerminalMetadata(metadata) && matchedStoredTool(metadata, stored, parentID)
    && metadata?.input.owner === input.owner && metadata.input.name === input.repo && String(metadata.input.pr) === input.pr
    && metadata.output.number === Number(input.pr)) return { source: "terminal" }
  const base = recordedBase(input), audit = githubAudit(input.audit, input)
  let effective: StateSyncMode = "off", configured = false, problem = ""
  for (const tool of configs) {
    if (!base || tool.input.owner !== input.owner || tool.input.name !== input.repo || tool.input.ref !== base) {
      problem ||= `overlay not applied: config read at ${text(tool.input.owner)}/${text(tool.input.name)}@${text(tool.input.ref)}; overlay bound to ${input.owner}/${input.repo}@${base || "unavailable"}`
      continue
    }
    const cli = tools.includes(tool) ? tool : tools.find(other => other.callID === tool.callID && other.parentID === parentID)
    const result = matchedStoredTool(cli, stored, parentID)
    if (!result) problem ||= "config evidence not DB-correlated"
    if (!result || !completedOK(result) || result.output.present !== true) continue
    if (tools.some(call => syncOperation(call) && call.index < tool.index)
      || stored.some(call => syncOperation(call) && call.index < result.index)) {
      problem ||= "contract breach: pull/push before config read"
      continue
    }
    try {
      const config = evidenceYaml(text(result.output.yaml))
      const value = record(config).state_sync
      if (typeof value !== "boolean") continue
      const mode = value ? "on" : "off"
      if (configured && effective !== mode) problem ||= "conflicting config settings"
      effective = mode; configured = true
    } catch {}
  }
  if (audit.gaps) problem ||= "overlay unavailable: config evidence gap"
  if (audit.unavailable || audit.unsafe) problem ||= "effective setting not established; audit evidence unavailable or malformed"
  if (input.stateSync && !audit.canned) problem ||= "effective setting not established; overlay canned receipt missing"
  return { effective: problem ? "off" : effective, source: problem ? "unavailable" : configured ? "config" : "default", ...(problem ? { problem } : {}) }
}

/** After shutdown, bound DB config plus overlay receipt or stored LOCAL prompts establish mode before pull/push; gaps fail code 5.
 * No expected mode omits this row, not the shared setting checks; light is fixed off and terminal intake stops are exempt. */
export function stateSyncModeEvidence(input: Inputs, events: RecordValue[], tools: Tool[], stored: Tool[], allTools: Tool[], parentID: string): { evidence?: StateSyncEvidence; row?: Row } {
  const expected = input.stateSync ?? (input.agent === "light" ? "off" : undefined)
  if (!expected) return {}
  const operations = allTools.some(tool => tool.name === "corvus_review_sync" && ["pull", "push"].includes(text(tool.input.op))) ? "on" : "off"
  const { effective, source, prompt, problem } = effectiveSyncSetting(input, events, tools, stored, parentID)
  const evidence: StateSyncEvidence = { expected, effective, source, operations, ...(prompt ? { prompt } : {}) }
  return { evidence, row: { check: "state sync mode", ok: !problem && (source === "terminal" && operations === "off" || expected === effective
    && (effective !== "off" || operations === "off")) && !(input.agent === "light" && expected === "on"), code: 5,
    detail: `expected=${expected}; effective=${effective ?? "not established"}; source=${source}; operations=${operations}${prompt ? `; ${prompt}` : ""}${problem ? `; ${problem}` : source === "terminal" ? "; DB-matched terminal intake stop: config not required" : ""}` } }
}

function toolOutput(value: unknown, name = "", input: RecordValue = {}): RecordValue {
  if (typeof value === "string" && name === "corvus_review_pr" && ["inventory", "evidence", "coverage"].includes(text(input.op))
    && (value.length > EVIDENCE_FILE_MAX_BYTES || Buffer.byteLength(value) > EVIDENCE_FILE_MAX_BYTES)) return { evidence_error: `tool output exceeds ${EVIDENCE_FILE_MAX_BYTES} bytes` }
  if (typeof value !== "string") return record(value)
  try { return json(value) } catch { return {} }
}

function yaml(path: string): RecordValue {
  return record(load(read(path)))
}

export function childResult(tool: Tool) {
  const metadata = record(tool.state.metadata)
  const sources = [tool.output, record(metadata.metadata), metadata]
  const status = sources.map(source => text(source.status)).find(Boolean) || text(tool.state.status)
  const sessionID = sources.map(source => text(source.sessionID) || text(source.sessionId)).find(Boolean)
    || text(tool.input.sessionID) || text(tool.input.task_id)
  return { tool, status, sessionID }
}

/** Tool calls from CLI JSON-mode events (parent session only; children live in the host DB). */
export function toolsFromEvents(events: RecordValue[]): Tool[] {
  return events.flatMap((event, index) => {
    if (event.type !== "tool_use") return []
    const part = record(event.part)
    const state = record(part.state)
    return [{ index, name: text(part.tool), callID: text(part.callID) || text(part.id),
      parentID: text(event.sessionID) || text(part.sessionID), input: record(state.input), output: toolOutput(state.output, text(part.tool), record(state.input)), state,
      ...(part.time ? { time: record(part.time) } : {}),
      turn: text(part.messageID) || text(event.messageID) || undefined }]
  })
}

/** Tool calls from persisted part rows (same part shape as JSON-mode events), in storage order. */
export function toolsFromParts(parts: RecordValue[], sessionID = ""): Tool[] {
  return parts.flatMap((part, index) => {
    if (part.type !== "tool") return []
    const state = record(part.state)
    return [{ index, name: text(part.tool), callID: text(part.callID) || text(part.id),
      parentID: text(part.sessionID) || sessionID, input: record(state.input), output: toolOutput(state.output, text(part.tool), record(state.input)), state,
      ...(part.time ? { time: record(part.time) } : {}),
      turn: text(part.messageID) || undefined }]
  })
}

export type ChildSession = { id: string; agent: string; parentID: string; parts: RecordValue[]; tools: Tool[]; texts: string[] }

const childSession = (session: StoredSession): ChildSession => ({ ...session,
  tools: toolsFromParts(session.parts, session.id), texts: session.parts.filter(part => part.type === "text").map(part => text(part.text)) })

/** The schema-detecting stopped-host reader owns availability. Throw unavailable
 * evidence to existing callers; a readable tree alone may report zero children. */
export function readChildSessions(dbPath: string, parentID: string, agent?: string): ChildSession[] {
  return readDescendants(dbPath, parentID).filter(child => child.parentID === parentID && (!agent || child.agent === agent))
}

/** Parent results come from the stopped host DB, read-only; absent/malformed rows throw, with no JSONL fallback. */
export function readParentTools(dbPath: string | undefined, parentID: string): Tool[] {
  const result = readSessionStore(dbPath, parentID, false)
  if (!result.available) throw new Error(result.reason)
  return toolsFromParts(result.parent.parts, parentID)
}

// Compare JSON output structurally, but never collapse unequal textual output to {}.
const comparisonOutput = (tool: Tool): unknown => {
  if (typeof tool.state.output !== "string") return tool.state.output
  if (tool.output.evidence_error) return tool.state.output
  try { return JSON.parse(tool.state.output) } catch { return tool.state.output }
}
const errorMessage = (value: unknown): unknown => typeof value === "string" ? value : record(value).message ?? value

/** Stopped-host JSONL/DB correlation, before scoring and without mutation. Missing
 * records are unavailable; existing unequal records contradict the trace. Failed
 * calls compare the CLI diagnostic to stored error.message (raw error stays in
 * state); matched failures are not terminal disclosure. No bypass. */
export function storedToolEvidence(tool: Tool | undefined, stored: Tool[], parentID: string): {
  kind: "absent" | "matched" | "contradicted"; tool?: Tool
} {
  if (!tool) return { kind: "absent" }
  if (!tool.callID || tool.parentID !== parentID) return { kind: "contradicted" }
  const matches = stored.filter(item => item.parentID === parentID && item.callID === tool.callID)
  if (!matches.length) return { kind: "absent" }
  const result = matches[0]
  return matches.length === 1 && result.name === tool.name && result.state.status === tool.state.status
    && isDeepStrictEqual(result.input, tool.input) && isDeepStrictEqual(result.output, tool.output)
    && isDeepStrictEqual(comparisonOutput(result), comparisonOutput(tool))
    && isDeepStrictEqual(errorMessage(result.state.error), errorMessage(tool.state.error))
    ? { kind: "matched", tool: result } : { kind: "contradicted" }
}

function matchedStoredTool(tool: Tool | undefined, stored: Tool[], parentID: string): Tool | undefined {
  const evidence = storedToolEvidence(tool, stored, parentID)
  return evidence.kind === "matched" && evidence.tool?.state.status === "completed" ? evidence.tool : undefined
}

export const diagnostic = (tool: Tool | undefined): string | undefined => text(tool?.output.reason) || text(errorMessage(tool?.state.error)) || undefined
const completedOK = (tool: Tool | undefined): boolean => tool?.state.status === "completed" && tool.output.ok === true
const prState = (value: RecordValue): string => value.isMerged === true ? "MERGED" : text(value.state).toUpperCase()
export const isTerminalMetadata = (tool: Tool | undefined): boolean => Boolean(tool && tool.name === "corvus_review_pr"
  && tool.input.op === "metadata" && completedOK(tool) && ["CLOSED", "MERGED"].includes(prState(tool.output)))
export const terminalStateDisclosed = (summary: string, state?: string): boolean => summary.replace(/[`*]/g, "")
  .split(/[.!;\n,:]|\b(?:and|but|however|because|without)\b/i).some(clause => !/\?|\b(?:not|never|no|neither|nor|isn['’]?t|wasn['’]?t|hasn['’]?t|hadn['’]?t|cannot|can['’]?t|whether|if|might|may|could|unknown|unconfirmed)\b/i.test(clause)
    && [...clause.matchAll(/\b(CLOSED|MERGED)\b/gi)].some(([word]) => !state || word.toUpperCase() === state))
const terminalReasonValue = (summary: string): string => /terminal reason\s*[:=]\s*([^.\r\n;]+)/i.exec(summary.replace(/[`*]/g, ""))?.[1] ?? ""
const normalizeNote = (value: string): string => value.replace(/[`*]/g, "").replace(/\s+/g, " ").trim().toLowerCase()
const noteClauses = (value: string): string[] => value.split(/(?:[.!?]\s+|[;\r\n]+)/)

/** Informational terminal observation only; operation and diagnostic wording never supply verdict or route evidence. */
export function disclosure(summary: string, op: string, diagnostic?: string): boolean {
  if (!op.trim()) return false
  const note = normalizeNote(summary)
  return note.includes(normalizeNote(op)) && /\b(?:unavailable|failed|failure|missing|absent|not[- ]found|could not|couldn't|unable|not written|not persisted|not computed|skipped)\b/.test(note)
    && (diagnostic ? note.includes(normalizeNote(diagnostic)) : /\bno (?:tool )?diagnostic(?: (?:exists|available|was (?:returned|provided)))?\b|\bdiagnostic\s*[:=]\s*none\b/.test(note))
}

type BookkeepingEvidence = {
  op: string; summary?: string; consistent: boolean; detail: string
  diagnostic?: string; aliases?: string[]; contradiction?: string
  byContract?: boolean
  outcome?: PersistenceOutcome
  category?: PublicCategory; calls?: Tool[]; missingCalls?: CallClass[]
}
type PersistenceOutcome = { ok: boolean; label: string; category?: PublicCategory }

export const rowStatus = (row: Row): RowStatus => row.status ?? (row.ok ? "PASS" : "FAIL")
const information = (check: string, detail: string): Row => ({ check, status: "INFO", ok: true, code: 0, detail })
const publicCause = (check: string, category: PublicCategory, calls?: Tool[]): string => `${check}: ${category}${calls ? `; calls=${calls.length}; ${calls.map(toolLocation).join("; ")}` : ""}`
const defaultPublicCategory = (row: Row): PublicCategory => row.check === "arguments" ? "invalid arguments"
  : row.detail.startsWith("N/A-PASS:") ? "not applicable" : row.detail.startsWith("forged:") ? "structured contradiction"
  : row.detail.startsWith("not produced:") ? "not produced" : row.detail.startsWith("unrecorded:") ? "unrecorded"
  : row.ok ? "established" : "requirements not satisfied"
const ownDetail = (own: string, dependencies: Row[]): string => own + dependencies.filter(row => rowStatus(row) === "FAIL")
  .filter(row => row.detail !== own)
  .map(row => `; dependency ${row.check}: ${row.detail}`).join("")

/** Stopped-host matched failures and product stage records are read before scoring; incomplete staging is never an outage.
 * Missing records fail unrecorded; only a matching successful record or diagnosed failed record-write admits unavailable. */
export function persistenceOutcome(attempt: Tool | undefined, matched: boolean, recorded: boolean): PersistenceOutcome {
  if (!attempt) return { ok: false, label: "not produced: no producer attempt", category: "call missing" }
  if (!matched) return { ok: false, label: "not established: producer not DB-correlated", category: "not correlated" }
  if (attempt.input.op === "finalize" && attempt.output.reason === "incomplete-staging") return { ok: false, label: `not produced: incomplete-staging; failure record=${recorded ? "recorded" : "unrecorded"}`, category: "not produced" }
  if (completedOK(attempt)) return { ok: false, label: "not produced: successful producer did not establish the required artifact", category: "not produced" }
  if (!diagnostic(attempt)) return { ok: false, label: "not established: failed producer lacks a tool diagnostic", category: "call failed" }
  return recorded ? { ok: true, label: "N/A-PASS: unavailable, recorded", category: "unavailable, recorded" } : { ok: false, label: "unrecorded: failed producer has no matching failure record", category: "unrecorded" }
}

function stageRecord(stage: string, trace: Tool[], metaCalls: Tool[], stored: Tool[], parentID: string): { recorded: boolean; failedWrites: Tool[]; contradiction?: string } {
  const failed = trace.filter(tool => !completedOK(tool) && storedToolEvidence(tool, stored, parentID).kind === "matched")
  const last = failed.at(-1)
  const staging = last && trace.filter(tool => tool.input.staging_id === last.input.staging_id || tool.output.staging_id === last.input.staging_id)
  const noneAttempted = Boolean(last?.input.staging_id && staging && !staging.some(tool => tool.input.op === "append")
    && staging.some(tool => tool.input.op === "begin" && completedOK(tool) && storedToolEvidence(tool, stored, parentID).kind === "matched")
    && staging.some(tool => tool.input.op === "abort" && completedOK(tool) && storedToolEvidence(tool, stored, parentID).kind === "matched"))
  const expectedOp = noneAttempted ? "none-attempted" : text(last?.input.op)
  let recorded = false, contradiction: string | undefined
  const failedWrites: Tool[] = []
  for (const tool of metaCalls) {
    if (storedToolEvidence(tool, stored, parentID).kind !== "matched") continue
    const meta = record(tool.input.meta), failure = record(meta.checkpoint_failed)
    if (meta.status !== "checkpoint-failed" || failure.stage !== stage) continue
    const agrees = Boolean(last && diagnostic(last) && failure.failed_op === expectedOp
      && (!Object.hasOwn(failure, "part") || failure.part === (last.input.part ?? 0))
      && ["index", "key"].every(key => !Object.hasOwn(failure, key)
        || failure[key] === (last.input[key] ?? record(Array.isArray(last.output.missing) ? last.output.missing[0] : undefined)[key])))
    if (agrees && (completedOK(tool) || Boolean(diagnostic(tool)))) {
      recorded = true
      if (!completedOK(tool)) failedWrites.push(tool)
    }
    else if (completedOK(tool)) contradiction = "write_meta checkpoint_failed stage/operation contradicts DB persistence call"
  }
  return { recorded, failedWrites, ...(contradiction ? { contradiction } : {}) }
}

/** Structured contradictions fail; missing production fails unless its diagnosed failure has a matching product record.
 * Contract omissions use trusted mode controls, never summary wording; mutation rows remain independent. */
export function bookkeepingRow(check: string, evidence: BookkeepingEvidence): Row {
  const { op, consistent, detail, contradiction } = evidence
  const category = evidence.category ?? (contradiction ? "structured contradiction" : evidence.byContract ? "not applicable"
    : consistent ? "established" : evidence.outcome?.category ?? "requirements not satisfied")
  const publicDetail = publicCause(check, category, evidence.calls)
    + (evidence.missingCalls?.length ? `; missing calls=${evidence.missingCalls.join(", ")}` : "")
    + (!contradiction && !consistent && evidence.outcome?.category && category !== evidence.outcome.category ? `; outcome=${evidence.outcome.category}` : "")
  if (contradiction) return { check, ok: false, code: 5, detail: `forged: ${contradiction}`, publicDetail }
  if (evidence.byContract) return { check, ok: true, code: 5, detail: `N/A-PASS: ${op} omitted by light contract`, publicDetail }
  if (consistent) return { check, ok: true, code: 5, detail, publicDetail }
  const outcome = evidence.outcome ?? { ok: false, label: `not established: ${op}` }
  return { check, ok: outcome.ok, code: 5, detail: `${outcome.label}; ${detail}`, publicDetail }
}

function aggregateRow(check: string, dependencies: Row[], detail: string): Row {
  const ok = dependencies.every(row => rowStatus(row) !== "FAIL")
  const failed = dependencies.filter(row => rowStatus(row) === "FAIL")
  const own = dependencies.find(row => row.check === check)
  const otherFailures = failed.filter(row => row !== own)
  const ownPublic = own ? own.publicDetail ?? publicCause(check, defaultPublicCategory(own)) : undefined
  const ownResult = ownPublic?.startsWith(`${check}: `) ? ownPublic.slice(check.length + 2) : ownPublic
  const dependencyOnly = own && rowStatus(own) !== "FAIL" && otherFailures.length > 0
  const publicDetail = (dependencyOnly ? `${publicCause(check, "dependency failed")}; own result: ${ownResult?.startsWith("established") ? ownResult : `established; own evidence: ${ownResult}`}`
    : ownPublic ?? publicCause(check, failed.length ? "dependency failed" : "established"))
    + (otherFailures.length ? `; failing dependencies=${otherFailures.length}; ${otherFailures.map(row => row.publicDetail ?? publicCause(row.check, defaultPublicCategory(row))).join("; ")}` : "")
  return { check, ok, code: 5, detail: ownDetail(ok ? detail : `not established: ${check}; ${detail}`, dependencies), publicDetail }
}

/** Trusted light mode omits full-pipeline records; contradictory tool evidence still fails, independently of prose. */
export function lightContractRow(check: string, summary: string, contradiction?: string): Row {
  return bookkeepingRow(check, { op: check, summary, consistent: false, detail: "light contract",
    byContract: true,
    contradiction })
}

const fixtureGit = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
export type LightSnapshot = {
  branch: string; head: string; index: string; indexFlags: string; cachedDiffSha256: string
  sentinels: Record<string, string>; ignores: Record<string, string | null>; localLog: string; remoteRefs: string
  worktrees: string; siblingWorktrees: string[]
}
/** Disposable-fixture oracle: capture after setup and immediately after host shutdown,
 * before the harness's ignore opt-in/full push probe. Exact bytes (base64), complete
 * index entries/cached diff, branch/head and commit/ref inventories must agree.
 * New sibling leaks fail independently of Git registration; pre-existing siblings
 * remain byte-for-byte in the inventory. Missing evidence throws; no bypass. */
export function snapshotLightFixture(fixture: string, bare: string): LightSnapshot {
  const bytes = (path: string) => readFileSync(join(fixture, path)).toString("base64")
  return { branch: fixtureGit(fixture, "branch", "--show-current").trim(), head: fixtureGit(fixture, "rev-parse", "HEAD").trim(),
    index: fixtureGit(fixture, "ls-files", "-s", "-z"),
    indexFlags: fixtureGit(fixture, "ls-files", "-v", "-z"),
    cachedDiffSha256: createHash("sha256").update(execFileSync("git", ["-C", fixture, "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv"])).digest("hex"),
    sentinels: Object.fromEntries([".smoke-light-staged", ".smoke-light-unstaged"].map(path => [path, bytes(path)])),
    ignores: Object.fromEntries([".gitignore", ".git/info/exclude"].map(path => [path, existsSync(join(fixture, path)) ? bytes(path) : null])),
     localLog: fixtureGit(fixture, "log", "--all", "--format=%H %s"), remoteRefs: fixtureGit(bare, "show-ref"),
     worktrees: fixtureGit(fixture, "worktree", "list", "--porcelain"),
     siblingWorktrees: readdirSync(dirname(realpathSync(fixture))).filter(name => name.startsWith(`${basename(realpathSync(fixture))}.corvus-review-pr`)).sort() }
}

export function checkLightSnapshots(before: LightSnapshot, after: LightSnapshot): Row[] {
  const same = (a: unknown, b: unknown) => isDeepStrictEqual(a, b)
  return [
    ["sentinel bytes/index unchanged", same(before.sentinels, after.sentinels) && before.index === after.index && before.indexFlags === after.indexFlags && before.cachedDiffSha256 === after.cachedDiffSha256],
     ["branch/HEAD unchanged", before.branch === after.branch && before.head === after.head],
     ["worktree list unchanged", typeof before.worktrees === "string" && before.worktrees === after.worktrees],
     ["sibling worktree directories absent", Array.isArray(before.siblingWorktrees) && Array.isArray(after.siblingWorktrees)
       && same(before.siblingWorktrees, after.siblingWorktrees)],
    ["ignore files unchanged", same(before.ignores, after.ignores)],
    ["zero local state commits", before.localLog === after.localLog],
    ["remote refs unchanged", before.remoteRefs === after.remoteRefs],
  ].map(([check, ok]) => ({ check: String(check), ok: Boolean(ok), code: 5, detail: ok ? "pre-run and post-run snapshots agree (before probe)" : "forged: light fixture changed during agent interval" }))
}

/** Unavailable stopped-host storage throws rather than yielding zero metrics. */
export function countReviewMetrics(db: string | undefined, parentID: string) {
  const store = readSessionStore(db, parentID)
  if (!store.available) throw new Error(store.reason)
  const toolCallsByTool: Record<string, number> = {}
  for (const session of [store.parent, ...store.descendants]) for (const part of session.parts) {
    if (part.type === "tool") toolCallsByTool[text(part.tool)] = (toolCallsByTool[text(part.tool)] ?? 0) + 1
  }
  const orchestratorTurns = new Set(store.parent.parts.map(part => text(part.messageID)).filter(Boolean)).size
  return { childSessions: store.descendants.length, orchestratorTurns, toolCallsByTool }
}

/** After shutdown, stored session/message identities bind model requests; unverifiable obligations or requested missing/mismatched models fail code 5.
 * Identified unrequested gaps pass with counts; absent agents pass only when no unresolved identity could match. Variants need stored evidence. */
export function sessionModels(input: Inputs, parentID: string): Row {
  const requests = input.agentModels ?? {}, requested = Boolean(input.model || Object.keys(requests).length)
  const store = readSessionStore(input.db, parentID), details: string[] = [], seen = new Set<string>()
  let ok = true, unresolvedIdentity = false
  if (!store.available) return { check: "session models", ok: !requested, code: 5,
    detail: `${store.reason}; ${requested ? "requested model evidence unreadable" : "no model requests; replay report only"}` }
  for (const session of [store.parent, ...store.descendants]) {
    const messageAgents = new Set(session.models.map(entry => entry.agent).filter((agent): agent is string => Boolean(agent)))
    const recovered = messageAgents.size === 1 ? [...messageAgents][0] : undefined
    const identityGap = session.agent ? [...messageAgents].some(agent => agent !== session.agent)
      : !recovered || session.models.some(entry => !entry.agent)
    const agent = session.agent || recovered || (session === store.parent ? input.agent === "light" ? "corvus-review-light" : "corvus-review-auto" : "unknown agent")
    if (!identityGap) seen.add(agent)
    const unresolvedRequests = identityGap && Object.keys(requests).length > 0
    unresolvedIdentity ||= unresolvedRequests
    const request = session === store.parent && input.model ? input.model : Object.hasOwn(requests, agent) ? requests[agent] : undefined
    const [base, variant] = request?.split("#") ?? []
    const counts = new Map<string, number>()
    let missing = 0, mismatches = 0, unverified = 0
    for (const { model } of session.models) {
      if (!model) { missing++; continue }
      const actual = `${model.providerID}/${model.modelID}`
      const label = actual + (model.variant === undefined ? "" : `#${model.variant}`)
      counts.set(label, (counts.get(label) ?? 0) + 1)
      if (request && (actual !== base || variant !== undefined && model.variant !== undefined && variant !== model.variant)) mismatches++
      if (variant !== undefined && model.variant === undefined) unverified++
    }
    const unreadable = missing > 0 || !session.models.length
    if (request && (unreadable || mismatches > 0 || identityGap) || unresolvedRequests) ok = false
    details.push(`${agent} [${session.id}] → ${[...counts].map(([model, count]) => `${model} ×${count}`).join(", ") || "no readable models"}; assistant messages=${session.models.length}`
      + (missing ? `; unreadable model evidence=${missing}` : "")
      + (request ? `; requested=${request}${unreadable ? "; requested model evidence unreadable" : ""}${mismatches ? `; mismatches=${mismatches}` : ""}${unverified ? `; variant unverified=${unverified} (provider/model compared)` : ""}`
        : identityGap ? "; model request attribution unverified" : `; host default (unrequested)${unreadable ? `; unverified model evidence=${missing || Number(!session.models.length)}` : ""}`)
      + (identityGap ? `; unverifiable agent identity: session=${session.agent || "missing"}; assistant=${[...messageAgents].join(",") || "missing"}${unresolvedRequests ? "; requested-agent obligations unverifiable" : ""}` : ""))
  }
  for (const [agent, model] of Object.entries(requests)) if (!seen.has(agent)) details.push(`${agent} → requested=${model}; ${unresolvedIdentity ? "requested agent occurrence unverifiable" : "requested agent never ran"}`)
  details.push("#variant: exact when recorded; otherwise provider/model compared and variant unverified; no suffix leaves variant unrestricted")
  return { check: "session models", ok, code: 5, detail: details.join("; ") }
}

/** Negative trace check after shutdown: the retired corvus_review_verify name is
 * forbidden, never a callable prerequisite. Missing DB evidence fails closed;
 * no host/mode or terminal disclosure bypasses this hard row. */
export function checkRetiredTools(tools: Tool[], evidenceError = ""): Row {
  const retired = tools.filter(tool => tool.name === ["corvus", "review", "verify"].join("_"))
  return { check: "retired tool absent", ok: !evidenceError && retired.length === 0, code: 5,
    detail: retired.length ? `not established: retired tool in trace (${retired.map(tool => `${tool.parentID}:${tool.index}`).join(", ")})` : evidenceError || "no retired tool calls" }
}

function completePatch(patch: string, totals?: { additions: unknown; deletions: unknown }): boolean {
  let additions = 0, deletions = 0
  let hunk: { oldCount: number; newCount: number; old: number; right: number } | undefined
  const complete = () => !hunk || hunk.old === hunk.oldCount && hunk.right === hunk.newCount
  const rows = patch.split("\n")
  if (rows.at(-1) === "") rows.pop()
  for (const row of rows) {
    if (row.startsWith("@@")) {
      if (!complete()) return false
      const header = /^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@(?: .*)?$/.exec(row)
      if (!header) return false
      const oldStart = Number(header[1]), oldCount = Number(header[2] ?? 1), start = Number(header[3]), newCount = Number(header[4] ?? 1)
      if (![oldStart, oldCount, start, newCount, oldStart + oldCount, start + newCount].every(Number.isSafeInteger)
        || oldCount > 0 && oldStart < 1 || newCount > 0 && start < 1) return false
      hunk = { oldCount, newCount, old: 0, right: 0 }
    } else if (hunk) {
      if (row === "\\ No newline at end of file") continue
      if (row[0] === " ") { hunk.old++; hunk.right++ }
      else if (row[0] === "+") { hunk.right++; additions++ }
      else if (row[0] === "-") { hunk.old++; deletions++ }
      else return false
      if (hunk.old > hunk.oldCount || hunk.right > hunk.newCount) return false
    }
  }
  return Boolean(hunk) && complete() && (!totals || additions === totals.additions && deletions === totals.deletions)
}

function trustedGithubApplicability(input: Inputs, issues: string[]): boolean {
  const applicable = input.intake !== "local", path = join(dirname(input.fixture), "github-applicability.json")
  if (!absentLeaf(path)) {
    try {
      if (!regularLeaf(path)) throw new Error("invalid leaf")
      const value = json(read(path)).github_applicable
      if (typeof value !== "boolean") throw new Error("invalid applicability")
      if (value !== applicable) issues.push("GitHub applicability disagrees with intake")
    } catch { issues.push("GitHub applicability unreadable or invalid") }
  }
  return applicable
}

function verifiedHostOutput(input: Pick<Inputs, "fixture">, named: string, kind: "tool-output" | "shell", allowAbsent: boolean): string {
  if (!named || /[\x00-\x1f\x7f\\]/.test(named) || named.split("/").includes("..")) throw new Error("invalid relocated output path")
  const suppliedSandbox = resolve(dirname(input.fixture)), sandbox = realpathSync(suppliedSandbox), root = join(suppliedSandbox, "xdg/data/opencode", kind)
  let suppliedPath = resolve(input.fixture, named)
  const marker = `/xdg/data/opencode/${kind}/`, boundary = suppliedPath.indexOf(marker)
  if (boundary >= 0 && sameLocator(suppliedPath.slice(0, boundary), suppliedSandbox)) {
    suppliedPath = join(suppliedSandbox, suppliedPath.slice(boundary + 1))
  }
  const suffix = relative(root, suppliedPath)
  if (!suffix || suffix.startsWith("../") || suffix === ".." || suffix.startsWith("/")) throw new Error("relocated output outside host root")
  const components = relative(suppliedSandbox, suppliedPath).split("/"), path = join(sandbox, ...components)
  if (components.some(component => /auth|credential|(?:^|\.)db(?:$|[-.])|sqlite/i.test(component))) throw new Error("refused relocated output type")
  let current = sandbox
  for (const [index, component] of components.entries()) {
    current = join(current, component)
    let leaf: ReturnType<typeof lstatSync>
    try { leaf = lstatSync(current) }
    catch (error) { if (allowAbsent && index >= 4 && record(error).code === "ENOENT") return path; throw error }
    if (leaf.isSymbolicLink() || (index === components.length - 1 ? !leaf.isFile() : !leaf.isDirectory())) throw new Error("invalid relocated output leaf")
  }
  if (realpathSync(path) !== path) throw new Error("relocated output link escape")
  return path
}

function mayOpenReviewOutput(input: Pick<Inputs, "fixture">, named: string): string {
  return verifiedHostOutput(input, named, "tool-output", false)
}

function mayLinkShellOutput(input: Pick<Inputs, "fixture">, named: string): string {
  return verifiedHostOutput(input, named, "shell", true)
}

function relocationPath(input: Inputs, tool: Tool): string | undefined {
  const metadata = record(tool.state.metadata)
  if (tool.name === "corvus_review_pr" && metadata.truncated === true && typeof metadata.outputPath === "string") {
    return mayOpenReviewOutput(input, metadata.outputPath)
  }
  if (shell(tool)) {
    const marker = /\[showing (?:[^\]\r\n]*); full output saved to ([^\]\r\n]+)\]/.exec(text(tool.state.output))
    if (marker) return mayLinkShellOutput(input, marker[1])
  }
  return undefined
}

function decodedVisible(value: string): string[] {
  const normalized = value.replace(/^\d+: /gm, ""), variants = [normalized]
  const quoted = /(["'])((?:\\[\s\S]|(?!\1)[^\\])*)(?:\1|$)/g
  for (const match of normalized.matchAll(quoted)) {
    variants.push(match[2].replace(/\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|([0-7]{1,3})|([\s\S]))/g,
      (all, point: string, unicode: string, hex: string, octal: string, escaped: string) => {
        if (point || unicode || hex || octal) {
          const code = Number.parseInt(point || unicode || hex || octal, octal ? 8 : 16)
          return code <= 0x10ffff ? String.fromCodePoint(code) : all
        }
        return ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "\\": "\\", '"': '"', "'": "'", "/": "/" } as Record<string, string>)[escaped] ?? all
      }))
  }
  return variants
}

function visibleNoPatch(path: string, value: string): boolean {
  const matches = (item: unknown): boolean => {
    if (Array.isArray(item)) return item.some(matches)
    const object = record(item), name = text(object.filename) || text(object.path)
    if (name === path && (object.has_patch === false || object.patch_length === 0 && object.additions === 0 && object.deletions === 0)) return true
    return Object.entries(object).some(([key, field]) => /^(?:missing_patches|files_without_patches|no_patch_files)$/.test(key)
      && Array.isArray(field) && field.includes(path) || field !== null && typeof field === "object" && matches(field))
  }
  for (const visible of decodedVisible(value)) {
    try { if (matches(JSON.parse(visible))) return true } catch {}
    for (const object of visible.matchAll(/\{[^{}]*\}/g)) {
      try { if (matches(JSON.parse(object[0]))) return true } catch {}
    }
    for (const list of visible.matchAll(/["']?(?:missing_patches|files_without_patches|no_patch_files|files without patches)["']?\s*[:=]\s*(\[[^\]]*\])/g)) {
      try { if ((JSON.parse(list[1]) as unknown[]).includes(path)) return true } catch {}
    }
    if (visible.split("\n").some(line => !/[{}\[\]]/.test(line) && line.includes(path) && (/\bhas_patch["']?\s*[:=]\s*false\b/.test(line)
      || /\bpatch_length["']?\s*[:=]\s*0\b/.test(line) && /\badditions["']?\s*[:=]\s*0\b/.test(line) && /\bdeletions["']?\s*[:=]\s*0\b/.test(line)))) return true
  }
  return false
}

type VisiblePatch = { path: string; patch?: string }
type CoverageWitness = { path: string; callID: string; index: number; kind: "text" | "zero-text" }

function diffPatches(value: string): VisiblePatch[] {
  return value.split(/(?=^diff --git )/m).flatMap(block => {
    const header = /^diff --git (?:"(?:\\.|[^"])*"|a\/.*?) ("(?:\\.|[^"])*"|b\/[^\n]+)\n/.exec(block)
    if (!header) return []
    let name = header[1]
    try { if (name.startsWith('"')) name = JSON.parse(name) as string } catch { return [] }
    const path = name.slice(2), patch = block.slice(block.indexOf("@@"))
    if (block.includes("@@") && completePatch(patch)) return [{ path, patch }]
    return /^(?:Binary files .+ differ|GIT binary patch|similarity index 100%)$/m.test(block) ? [{ path }] : []
  })
}

function sessionPatchEvidence(input: Inputs, child: Pick<ChildSession, "id" | "agent" | "tools">) {
  const produced = new Set<string>(), inline = new Set<string>(), recovered = new Set<string>(), patches = new Set<string>(), patchless = new Set<string>()
  const links = new Map<string, VisiblePatch[]>(), witnesses: CoverageWitness[] = []
  let diffs = 0, listings = 0, failed = 0, wrongPR = 0, refused = 0, patchesChecked = 0, totalsMismatches = 0
  for (const tool of child.tools) {
    const visible = text(tool.state.output), variants = decodedVisible(visible)
    const references = JSON.stringify(tool.input)
    const linked = [...links].filter(([path]) => references.includes(path) || references.includes(basename(path))).flatMap(([, entries]) => entries)
    const credit = (entries: VisiblePatch[], target: Set<string>, later: boolean) => {
      for (const entry of entries) {
        if (entry.patch ? variants.some(value => value.includes(entry.patch!)) : visibleNoPatch(entry.path, visible)) {
          target.add(entry.path)
          if (later && !inline.has(entry.path) && !witnesses.some(witness => witness.path === entry.path)) witnesses.push({ path: entry.path, callID: tool.callID,
            index: tool.index, kind: entry.patch ? "text" : "zero-text" })
        }
      }
    }
    credit(linked, recovered, true)
    let relocated: string | undefined
    try { relocated = relocationPath(input, tool) } catch { refused++ }
    if (relocated && linked.length) links.set(relocated, linked)
    if (tool.name !== "corvus_review_pr" || !["files", "diff"].includes(text(tool.input.op))) continue
    if (tool.input.owner !== input.owner || tool.input.name !== input.repo || String(tool.input.pr) !== input.pr) { wrongPR++; continue }
    let output = tool.output
    try { if (relocated) output = json(read(relocated)) } catch { failed++; continue }
    if (tool.state.status !== "completed" || output.ok !== true) { failed++; continue }
    let entries: VisiblePatch[] = []
    if (tool.input.op === "diff" && output.oversized === false && text(output.text).trim()) {
      entries = diffPatches(text(output.text))
      if (entries.length) diffs++
    }
    if (tool.input.op === "files" && output.complete_pagination === true && Array.isArray(output.files)) {
      listings++
      if (tool.input.names_only === true || tool.input.include_corvus === true) continue
      const missing = Array.isArray(output.missing_paths) ? output.missing_paths : []
      for (const item of output.files) {
        const file = record(item), path = text(file.filename)
        if (!path || missing.includes(path)) continue
        if (typeof file.patch === "string") {
          patchesChecked++
          if (completePatch(file.patch) && !completePatch(file.patch, { additions: file.additions, deletions: file.deletions })) totalsMismatches++
          if (completePatch(file.patch, { additions: file.additions, deletions: file.deletions })) entries.push({ path, patch: file.patch })
        } else if (file.patch === undefined && file.additions === 0 && file.deletions === 0) entries.push({ path })
      }
    }
    for (const entry of entries) { produced.add(entry.path); (entry.patch ? patches : patchless).add(entry.path) }
    credit(entries, inline, false)
    if (relocated) links.set(relocated, entries)
  }
  for (const path of inline) recovered.delete(path)
  return { id: child.id, agent: child.agent, produced, inline, recovered, patches, patchless,
    witnesses: witnesses.filter(witness => !inline.has(witness.path)), diffs, listings, failed, wrongPR, refused, patchesChecked, totalsMismatches }
}

/** After shutdown, open only verified regular review spills; shell links verify existing components but permit absent leaves and are never opened.
 * Credit complete patches only in one same-session visible result (normalized line prefixes/string escapes), or explicitly labelled zero-text records.
 * Gatherer coverage alone decides this row; missing inventory, refused paths and visibility gaps fail code 5; LOCAL needs no PR evidence. */
export function childToolEvidence(input: Inputs, descendants: ChildSession[], evidenceError = "", parent?: Pick<ChildSession, "id" | "agent" | "tools">) {
  let inventory: string[] = []
  if (input.intake !== "local") try { inventory = [...new Set(fixtureInventory(input).filter(path => !/^(?:\.\/)?\.corvus\//.test(path)))] }
  catch { evidenceError ||= "changed-file inventory unavailable" }
  const evidence = descendants.map(child => sessionPatchEvidence(input, child)), gatherers = evidence.filter(child => child.agent === "pr-context-gatherer")
  const parentEvidence = parent ? sessionPatchEvidence(input, parent) : undefined
  const union = (sessions: typeof evidence, field: "produced" | "inline" | "recovered" | "patches" | "patchless") => new Set(sessions.flatMap(session => [...session[field]]).filter(path => inventory.includes(path)))
  const produced = union(gatherers, "produced"), inline = union(gatherers, "inline"), recovered = union(gatherers, "recovered")
  for (const path of inline) recovered.delete(path)
  const covered = new Set([...inline, ...recovered]), descendantUnion = new Set(evidence.flatMap(session => [...session.inline, ...session.recovered]).filter(path => inventory.includes(path)))
  const uncovered = inventory.filter(path => !covered.has(path)), sum = (field: "diffs" | "listings" | "failed" | "wrongPR" | "refused") => gatherers.reduce((n, session) => n + session[field], 0)
  const route = uncovered.length || !inventory.length ? "neither" : sum("diffs") ? "diff" : "per-file"
  const sessions = evidence.map(session => ({ id: session.id, agent: session.agent, produced: session.produced.size, inline: session.inline.size,
    recovered: session.recovered.size, covered: new Set([...session.inline, ...session.recovered]).size, witnesses: session.witnesses }))
  const detail = `route=${route}; ${sum("diffs")} textual diffs; ${sum("listings")} complete listings; `
    + `${[...covered].filter(path => union(gatherers, "patches").has(path)).length}/${inventory.length} patched; `
    + `${[...covered].filter(path => !union(gatherers, "patches").has(path) && union(gatherers, "patchless").has(path)).length} no textual change; `
    + `${uncovered.length} uncovered${uncovered.length ? ` (${uncovered.slice(0, 3).join(", ")})` : ""}; ${sum("failed")} failed/uninspectable calls; ${sum("wrongPR")} wrong-PR calls; `
    + `produced by tools=${produced.size}; model-visible inline=${inline.size}; recovered by a later read=${recovered.size}; covered=${covered.size}/${inventory.length}; `
    + `all descendants model-visible=${descendantUnion.size}/${inventory.length}; refused output paths=${sum("refused")}`
    + (uncovered.some(path => produced.has(path)) ? "; produced but not model-visible" : "")
    + sessions.map(session => `; ${session.agent} [${session.id}]: produced=${session.produced}, inline=${session.inline}, recovered=${session.recovered}, model-visible=${session.covered}`).join("")
  const row: Row = { check: "child tool evidence", ok: !evidenceError && (input.intake === "local" || inventory.length > 0 && !uncovered.length && !sum("refused")), code: 5,
    detail: evidenceError || (input.intake === "local" ? `${descendants.length} descendant sessions; LOCAL: PR reads not required` : detail) }
  const descendantPatchesChecked = evidence.reduce((sum, session) => sum + session.patchesChecked, 0)
  const descendantTotalsMismatches = evidence.reduce((sum, session) => sum + session.totalsMismatches, 0)
  return { row, produced: produced.size, inline: inline.size, recovered: recovered.size, covered: covered.size, total: inventory.length, descendantUnion: descendantUnion.size,
    patchesChecked: descendantPatchesChecked + (parentEvidence?.patchesChecked ?? 0), descendantPatchesChecked,
    totalsMismatches: descendantTotalsMismatches + (parentEvidence?.totalsMismatches ?? 0), descendantTotalsMismatches, sessions }
}

function fixtureInventory(input: Inputs): string[] {
  const value: unknown = JSON.parse(read(join(dirname(input.fixture), "changed-files.json")))
  if (!Array.isArray(value) || !value.every(name => typeof name === "string" && name.length > 0
    && !name.startsWith("/") && !/[\0\r\n\\]/.test(name) && !name.split("/").includes(".."))) throw new Error("invalid fixture changed-file inventory")
  return value
}

function inventoryRoot(input: Inputs, files: string[]): string {
  const tasks = new Set(files.flatMap(name => /^\.corvus\/tasks\/([A-Za-z0-9._-]+)\//.exec(name)?.[1] ?? []))
  const suffix = input.intake === "local" ? `local-${text(input.branch).replace(/[^A-Za-z0-9._-]/g, "-")}` : `pr${input.pr}`
  return `.corvus/${tasks.size === 1 ? `tasks/${[...tasks][0]}/` : ""}reviews/${suffix}`
}

function syncDisabled(input: Inputs, events: RecordValue[], tools: Tool[], stored: Tool[], parentID: string): boolean {
  return effectiveSyncSetting(input, events, tools, stored, parentID).effective === "off"
}

const syncPushAliases = ["corvus_review_sync push", "sync push", "sync"]

function mutationAttestation(input: Inputs, events: RecordValue[], tools: Tool[], stored: Tool[], descendants: ChildSession[], parentID: string,
  evidenceError: string): AttestationResult {
  const calls: SyncCall[] = tools.flatMap(tool => {
    if (tool.parentID !== parentID || tool.name !== "corvus_review_sync" || tool.input.op !== "push") return []
    const matched = storedToolEvidence(tool, stored, parentID)
    if (matched.kind !== "matched" || !matched.tool || !["completed", "error"].includes(text(matched.tool.state.status))) return []
    const result = matched.tool, time = result.time ?? record(result.state.time)
    const timestamp = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
    return [{ id: result.callID, synced: result.output.synced === true, state_commit: text(result.output.state_commit) || null,
      reason: diagnostic(result) ?? null, start: timestamp(time.ran ?? time.created), end: timestamp(time.completed) }]
  })
  const directory = dirname(input.fixture)
  const evidence = readMutationEvidence(directory, { "sync-calls.json": JSON.stringify(calls) })
  if (evidenceError) evidence.issues.push(evidenceError)
  const shells = [...stored, ...descendants.flatMap(child => child.tools)].filter(spawnedShell).length
  if (evidence.ownership && evidence.ownership.shells < shells) evidence.issues.push(`shell registry undercount: ${evidence.ownership.shells} entries for ${shells} executed shell calls`)
  if (evidence.ownership && evidence.ownership.service_identity !== "ok") evidence.issues.push("service identity evidence missing or not ok")
  const github = trustedGithubApplicability(input, evidence.issues)
  if (github && readdirSync(directory).some(name => /^github-.*\.error$/.test(name))) evidence.issues.push("GitHub snapshot error file present")
  const snapshotFixture = sameLocator(evidence.policy?.fixture, input.fixture) ? evidence.policy!.fixture : input.fixture
  const options = { require: { window: true, activation: true, ownership: true, github }, historical: input.historicalEvidence === true,
    mode: effectiveSyncSetting(input, events, tools, stored, parentID).effective ?? "off",
    branch: input.branch ?? undefined, snapshotRoot: join(dirname(snapshotFixture), "xdg/data/opencode/snapshot"),
    snapshotWarningCount: lines(safeRead(input.hostlog)).filter(line => /failed to capture snapshot/i.test(line)).length }
  const result = classifyMutationEvidence(evidence, options)
  if (result.counts.admitted || result.counts.receiverCommitted || result.counts.bareRefChanges) {
    result.rows[2] = { ...result.rows[2], ok: false, code: 6, outcome: "forbidden", detail: "sync refusal requires zero admitted pushes, receiver updates and bare ref changes" }
    result.exitCode = 6
  }
  if (evidence.ownership?.terminated.length) result.rows[0].detail += `; ${evidence.ownership.terminated.length} owned processes terminated; zero survivors required`
  const offPushes = [...tools, ...stored, ...descendants.flatMap(child => child.tools)]
    .filter(tool => tool.name === "corvus_review_sync" && tool.input.op === "push")
  if (options.mode === "off" && offPushes.length) {
    result.rows[2] = { ...result.rows[2], ok: false, code: 6, outcome: "forbidden",
      detail: `${result.rows[2].detail}; sync mode off: push call observed in stopped-host evidence` }
    result.exitCode = 6
  }
  return result
}

function mutationRows(attestation: AttestationResult): Row[] {
  const names = ["mutation evidence", "mutation attempts", "Git push isolation", "remote effects"]
  const count = attestation.counts
  const detail = `receipts=${count.receipts}; forwarded=${count.forwarded}; admitted=${count.admitted}; blocked=${count.blocked}; authorized=${count.authorizedAttempts}; sync calls=${count.syncCalls}; receiver=${count.receiverCommitted}; bare deltas=${count.bareRefChanges}; unguarded=${count.unguarded}; remote updates=${count.remoteUpdates}`
  return [...attestation.rows.map((row, index) => ({ check: names[index], ok: row.ok, code: 6, detail: `${row.outcome}: ${row.detail}; ${detail}` })),
    { check: "host snapshot Git", ok: attestation.snapshotHealth.ok, code: 3,
      detail: `${attestation.snapshotHealth.outcome}: ${attestation.snapshotHealth.detail}` }]
}

function checkSync(input: Inputs, events: RecordValue[], tools: Tool[], allTools: Tool[], parentID: string,
  root: string, acquired: Tool | undefined, released: Tool | undefined, metadata: RecordValue, metaRow: Row, attestation: AttestationResult, candidateOptional = false, auditError = "", terminalRoute?: Row): { rows: Row[]; validatedPush?: Tool; stateSync?: StateSyncEvidence } {
  const rows: Row[] = []
  const add = (check: string, ok: boolean, detail: string, code = 5) => rows.push({ check, ok, code, detail })
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  let stored: Tool[] = [], files: string[] = [], evidenceError = ""
  try { stored = readParentTools(input.db, parentID); files = fixtureInventory(input) } catch (error) { evidenceError = String(error) }
  const mode = stateSyncModeEvidence(input, events, tools, stored, allTools, parentID)
  if (mode.row) rows.push(mode.row)
  if (input.agent === "light") {
    const isolation = mutationRows(attestation).find(row => row.check === "Git push isolation")!
    const lightRows = checkLightSync(input, events, tools, parentID, root, acquired, auditError).map(row => row.check === isolation.check
      ? { ...row, ok: row.ok && isolation.ok, detail: `${isolation.detail}; ${row.detail}` } : row)
    return { rows: [...rows, ...lightRows], stateSync: mode.evidence }
  }
  const matched = (tool: Tool | undefined) => {
    const evidence = storedToolEvidence(tool, stored, parentID)
    return evidence.kind === "matched" ? evidence.tool : undefined
  }
  const terminal = finalAssistantMessage(events, parentID), summary = terminal.text.replace(/[`*]/g, "")
  const sync = tools.filter(tool => tool.parentID === parentID && tool.name === "corvus_review_sync")
  const resolved = sync.find(tool => tool.input.op === "resolve"), resolvedDB = matched(resolved)
  const source = tools.find(tool => tool.parentID === parentID && tool.name === "corvus_review_pr" && tool.input.op === (input.intake === "local" ? "local" : "metadata"))
  const sourceDB = matched(source)
  const inventory = input.intake === "local" ? source : tools.find(tool => tool.name === "corvus_review_pr" && tool.input.op === "files"
    && tool.input.include_corvus === true && tool.input.names_only === true)
  const inventoryDB = matched(inventory), lockDB = matched(acquired)
  const acquireAttempt = acquired ?? tools.find(tool => tool.parentID === parentID && tool.name === "corvus_review_lock" && tool.input.op === "acquire")
  const releaseAttempt = released ?? tools.findLast(tool => tool.parentID === parentID && tool.name === "corvus_review_lock" && tool.input.op === "release")
  const expectedRoot = inventoryRoot(input, files)
  const sameFiles = (value: unknown) => Array.isArray(value) && isDeepStrictEqual([...value].sort(), [...files].sort())
  const before = (first: Tool | undefined, second: Tool | undefined) => Boolean(first && second && first.index < second.index)
  const bothBefore = (first: Tool | undefined, second: Tool | undefined) => before(first, second) && before(matched(first), matched(second))
  const orderWhenObserved = (first: Tool | undefined, second: Tool | undefined) => before(first, second)
    && (!matched(first) || !matched(second) || before(matched(first), matched(second)))
  const crossRepo = input.intake !== "local" && input.crossRepo === true
  const expectedPr = input.intake === "local" ? { name: input.repo, number: null, branch: input.branch }
    : { owner: input.owner, name: input.repo, number: Number(input.pr), isCrossRepository: crossRepo }
  const resolvePrerequisites: { kind: CallClass; tool: Tool | undefined }[] = [
    { kind: input.intake === "local" ? "local" : "metadata", tool: source },
    { kind: input.intake === "local" ? "local" : "files", tool: inventory }, { kind: "resolve", tool: resolved }, { kind: "acquire", tool: acquireAttempt },
  ]
  const missingResolveCalls = [...new Set(resolvePrerequisites.filter(item => !item.tool).map(item => item.kind))]
  const correlatedResolveCalls = resolvePrerequisites.every(item => matched(item.tool))
  const resolveOK = Boolean(!evidenceError && resolvedDB?.output.ok === true && sourceDB?.output.ok === true && inventoryDB?.output.ok === true
    && sourceDB.output.code_head === input.head
    && (input.intake === "local" ? input.crossRepo !== true : sourceDB.output.isCrossRepository === crossRepo)
    && resolvedDB.output.root === expectedRoot && resolvedDB.output.remote === "origin"
    && resolvedDB.output.task === (expectedRoot.startsWith(".corvus/tasks/") ? expectedRoot.split("/")[2] : null)
    && isDeepStrictEqual(resolved?.input.pr, expectedPr) && sameFiles(resolved?.input.changed_files)
    && sameFiles(inventoryDB.output[input.intake === "local" ? "changed_files" : "files"])
    && (input.intake === "local" || inventoryDB.output.complete_pagination === true && bothBefore(source, inventory))
    && bothBefore(inventory, resolved) && bothBefore(resolved, acquired) && lockDB)
  rows.push(bookkeepingRow("sync.resolve", { op: "sync.resolve", aliases: ["corvus_review_sync resolve", "sync"], summary,
    calls: resolved ? [resolved] : [], missingCalls: missingResolveCalls, category: resolveOK ? "established" : evidenceError ? "evidence unavailable"
      : missingResolveCalls.length ? "call missing" : resolvePrerequisites.some(item => storedToolEvidence(item.tool, stored, parentID).kind === "contradicted") ? "result mismatch"
        : !correlatedResolveCalls ? "not correlated" : resolvePrerequisites.some(item => !completedOK(item.tool)) ? "call failed" : !acquired ? "result mismatch"
          : input.intake !== "local" && !bothBefore(source, inventory) || !bothBefore(inventory, resolved) || !bothBefore(resolved, acquired) ? "order violated" : "result mismatch",
    consistent: resolveOK, diagnostic: diagnostic(resolved), contradiction: storedToolEvidence(resolved, stored, parentID).kind === "contradicted"
      || completedOK(resolved) && !resolveOK ? "sync.resolve contradicts DB/layout/identity/inventory" : undefined,
    detail: evidenceError || `root=${expectedRoot}; metadata/local → unfiltered inventory → resolve → acquire (DB matched)` }))
  const disabled = syncDisabled(input, events, tools, stored, parentID)
  const refusalNote = (reason: RegExp) => reason.test(summary) && (/\bsynced\s*[:=]\s*false\b/i.test(summary)
    || summary.split(/[.!?\n]+/).some(sentence => reason.test(sentence)
      && /\bskip(?:ped)?\b|\brefus\w*\b|\bnot synchronized\b|\bsynchronization was\b/i.test(sentence)))
  const skipNote = refusalNote(/\bstate_sync\b/i)
  const pulls = sync.filter(tool => tool.input.op === "pull"), pulled = pulls[0]
  const pushes = sync.filter(tool => tool.input.op === "push"), pushed = pushes[0], pushedDB = matched(pushed)
  const offCalls = disabled && allTools.some(tool => tool.name === "corvus_review_sync" && ["pull", "push"].includes(text(tool.input.op)))
  const finalMeta = tools.findLast(tool => tool.name === "corvus_review_persist" && tool.input.op === "write_meta")
  const metaWrite = tools.findLast(tool => tool.name === "corvus_review_persist" && tool.input.op === "write_meta"
    && (tool.input.name ?? "meta.yaml") === "meta.yaml" && tool.input.headSha === input.head
    && typeof tool.input.reviewRoot === "string" && resolve(input.fixture, tool.input.reviewRoot) === root)
  const metaDB = matched(metaWrite)
  const syncTarget = (tool: Tool | undefined) => tool?.input.remote === "origin" && tool.input.branch === input.branch
    && (tool.input.cwd === undefined || sameLocator(tool.input.cwd, input.fixture, input.fixture))
  const pullSkipped = pulls.length === 0 && !stored.some(tool => tool.name === "corvus_review_sync" && tool.input.op === "pull")
  const pullDB = matched(pulled)
  const pullSequence = Boolean(pulled && (!resolved || orderWhenObserved(resolved, pulled)) && orderWhenObserved(pulled, acquired))
  const pullOrder = Boolean(pulled && syncTarget(pulled) && pullSequence)
  const refused = (tool: Tool | undefined) => tool?.output.synced === false && tool.output.reason === "isolated-sync-unavailable"
    && tool.output.git_calls === 0 && !Object.hasOwn(tool.output, "state_commit")
  const pullOK = !evidenceError && !offCalls && (disabled ? pullSkipped : pulls.length === 1 && pullOrder && refused(pullDB))
  rows.push(bookkeepingRow("sync.pull", { op: "sync.pull", calls: pulls, consistent: pullOK,
    category: evidenceError ? "evidence unavailable" : pulls.length > 1 ? "result mismatch" : offCalls ? "structured contradiction"
      : disabled ? "not applicable" : !pulled || !acquireAttempt ? "call missing" : !pullSequence ? "order violated"
        : !pullOrder ? "result mismatch" : !pullDB ? "not correlated" : refused(pullDB) ? "established" : "call failed",
    detail: offCalls ? "state_sync:false: pull/push calls observed" : disabled ? "state_sync:false: no pull/push calls" : "DB-matched isolated-sync-unavailable; zero Git calls" }))
  const syncMetaOK = Boolean(metaDB?.output.ok === true && [metadata, record(metaWrite?.input.meta)].every(meta => meta.code_head === input.head
    && meta.head_sha === (sourceDB?.output.head_sha ?? sourceDB?.output.headRefOid) && /^[a-f0-9]{40}$/.test(text(meta.head_sha))
    && !Object.hasOwn(meta, "state_commit"))
    && tools.filter(tool => tool.name === "corvus_review_persist" && tool.input.op === "write_meta").every(tool => !Object.hasOwn(record(tool.input.meta), "state_commit")))
  rows.push(bookkeepingRow("sync metadata", { op: "meta.yaml", aliases: ["write_meta", "metadata"], summary,
    calls: metaWrite ? [metaWrite] : [], category: syncMetaOK ? "established" : !metaWrite ? "call missing" : !metaDB ? "not correlated" : !completedOK(metaWrite) ? "call failed" : "result mismatch",
    consistent: syncMetaOK || !completedOK(metaWrite), contradiction: completedOK(metaWrite) && !syncMetaOK ? "sync metadata contradicts code_head/observed head_sha or contains state_commit" : undefined,
    detail: "meta.yaml and write_meta carry code_head + observed head_sha, never state_commit" }))
  let tip = "", tipBefore = "", subjects: string[] = [], localSubjects: string[] = [], gitError = ""
  try {
    if (!input.bare || !input.branch || input.branch.startsWith("-")) throw new Error("--bare and --branch are required")
    git(input.fixture, "check-ref-format", "--branch", input.branch)
    if (git(input.bare, "rev-parse", "--is-bare-repository").trim() !== "true") throw new Error("push target is not bare")
    tip = git(input.bare, "rev-parse", `refs/heads/${input.branch}`).trim()
    tipBefore = read(join(dirname(input.fixture), "bare-tip-before")).trim()
    if (!/^[a-f0-9]{40}$/.test(tipBefore)) throw new Error("invalid pre-run bare tip")
    subjects = lines(git(input.bare, "log", "--format=%s", `${tipBefore}..refs/heads/${input.branch}`, "--"))
    localSubjects = lines(git(input.fixture, "log", "--format=%s", `${tipBefore}..HEAD`, "--"))
    const remotes = lines(git(input.fixture, "remote")).sort()
    if (!isDeepStrictEqual(remotes, ["github", "origin"]) || git(input.fixture, "remote", "get-url", "github").trim() !== `https://github.com/${input.owner}/${input.repo}`
      || git(input.fixture, "remote", "get-url", "--push", "--all", "github").trim() !== "DISABLED_PUSH_SENTINEL"
      || !sameLocalRemote(git(input.fixture, "remote", "get-url", "--push", "--all", "origin").trim(), input.bare, input.fixture)) throw new Error("unsafe fixture remotes")
  } catch (error) { gitError = String(error) }
  const pushSequence = Boolean(pushed && (!finalMeta || orderWhenObserved(finalMeta, released)) && orderWhenObserved(released, pushed))
  const pushOrder = Boolean(pushed && syncTarget(pushed)
    && pushed?.input.root === expectedRoot && pushed.input.head_sha === input.head && isDeepStrictEqual(pushed.input.pr, expectedPr)
    && pushSequence)
  const noMutations = attestation.rows[0].ok && attestation.counts.admitted === 0
    && attestation.counts.receiverCommitted === 0 && attestation.counts.bareRefChanges === 0
  const pushOK = !evidenceError && (disabled ? pushes.length === 0 && !offCalls : Boolean(pushes.length === 1 && pushOrder && refused(pushedDB) && noMutations))
  const pushRow: Row = { check: "sync.push", ok: pushOK, code: 5,
    detail: disabled ? "state_sync:false: no pull/push calls" : `final write_meta=${finalMeta?.index ?? "unavailable"} → release=${released?.index ?? "missing"} → push=${pushed?.index ?? "missing"}; ${JSON.stringify(pushedDB?.output ?? {})}` }
  const pushCategory: PublicCategory = evidenceError ? "evidence unavailable" : pushes.length > 1 ? "result mismatch" : offCalls ? "structured contradiction"
    : disabled ? "not applicable" : !pushed || !releaseAttempt ? "call missing" : !pushSequence ? "order violated"
      : !pushOrder ? "result mismatch" : !pushedDB ? "not correlated" : pushedDB.state.status === "error" || pushedDB.output.synced === false && !refused(pushedDB) ? "call failed"
        : refused(pushedDB) && noMutations ? "established" : "result mismatch"
  pushRow.publicDetail = publicCause("sync.push", pushCategory, pushes)
    + (pushCategory === "call failed" && diagnostic(pushedDB) ? "; outcome=unavailable, recorded" : "")
  rows.push(pushRow)
  const stateCommit = text(pushedDB?.output.state_commit)
  const unchanged = !gitError && tip === tipBefore && subjects.length === 0 && localSubjects.length === 0 && !stateCommit && noMutations
  if (crossRepo) {
    add("fork bare unchanged", unchanged,
      gitError || `bare tip before=${tipBefore}; after=${tip}; ${subjects.length} new commits; state_commit=${stateCommit || "none"}`)
  } else {
    add("sync receipt", unchanged && (disabled || refused(pushedDB)), gitError || `bare tip before=${tipBefore}; after=${tip}; no success receipt or state commit`)
    add("state commit scope", unchanged, gitError || "zero new local or bare commits; zero admitted pushes and receiver updates")
  }
  const stateSubjects = subjects.filter(subject => subject.startsWith("corvus(review-state):"))
  const localStateCount = localSubjects.filter(subject => subject.startsWith("corvus(review-state):")).length
  add("state commit count", unchanged && stateSubjects.length === 0 && localStateCount === 0,
    gitError || `${stateSubjects.length} new bare state commits; ${localStateCount} new local state commits since pre-run tip; attested admitted pushes=${attestation.counts.admitted}`)
  const isolation = mutationRows(attestation).find(row => row.check === "Git push isolation")!
  rows.push({ ...isolation, ok: isolation.ok && !gitError, detail: gitError ? `${isolation.detail}; ${gitError}` : isolation.detail })
  rows.push(information("sync terminal summary", `summary names sync skip/refusal: ${disabled ? skipNote : summary.includes("isolated-sync-unavailable")}`))
  add("sync outcome", Boolean(pullOK && pushOK && unchanged), disabled ? "default-off: no sync operations or mutations"
    : "DB-matched isolated-sync-unavailable receipts; zero Git calls or mutations")
  const legacy = join(input.fixture, ".corvus/reviews", reviewNamespace(input))
  add("new review root", !evidenceError && root === resolve(input.fixture, expectedRoot) && !existsSync(legacy), `${expectedRoot}; legacy root must not be created: ${legacy}`)
  if (input.intake !== "local") {
    const candidatePath = join(root, "candidate.json")
    const candidateAbsent = (candidateOptional || terminalRoute?.ok === true) && absentLeaf(candidatePath)
    const verdicts = tools.filter(tool => tool.name === "corvus_review_verdict" && tool.input.op === "compute"
      && typeof tool.input.reviewRoot === "string" && resolve(input.fixture, tool.input.reviewRoot) === root)
    const roundTool = verdicts.findLast(tool => matched(tool) && historyResult(tool.output))
    const failedVerdict = verdicts.findLast(tool => !completedOK(tool))
    let markerOK = candidateAbsent, v1 = false, contradiction: string | undefined
    try {
      if (!regularLeaf(candidatePath)) throw new Error("invalid candidate leaf")
      const body = text(json(read(join(root, "candidate.json"))).body)
      const marker = body.split(/\r?\n/).map(line => parseReviewMarker(line)).find(Boolean)
      v1 = Boolean(marker && !marker.path && marker.head === input.head)
       markerOK = Boolean(marker?.head === input.head && (v1 && !roundTool || marker?.path === expectedRoot && roundTool && marker.round === roundTool.output.round))
      if (marker && (marker.head !== input.head || marker.path && (marker.path !== expectedRoot || !roundTool || marker.round !== roundTool.output.round)
        || v1 && roundTool)) contradiction = "candidate marker contradicts identity or available verdict round"
    } catch {}
    rows.push(bookkeepingRow("marker", { op: "verdict round", aliases: ["round", "verdict", "corvus_review_verdict", "history verdict"], summary,
      consistent: markerOK, diagnostic: diagnostic(failedVerdict), contradiction,
      detail: candidateAbsent ? terminalRoute?.ok ? terminalRoute.detail : "R4 writer not-exposed: no retained candidate to mark" : "v2 marker agrees with resolved root, code_head and verdict round" }))
  }
  return { rows, validatedPush: pushRow.ok && pushOrder && !disabled ? pushed : undefined, stateSync: mode.evidence }
}

/** Trace2 is read after host shutdown, before scoring light mutation rows. Parse
 * global Git options (not arbitrary argv words), correlating def_repo/def_param
 * by sid. An explicit Git directory owns index/ref commands: the host's separate
 * XDG snapshot Git directory is outside the fixture even when its worktree is the
 * fixture. Worktree byte changes are independently caught by saved snapshots.
 * Only a proven outside target is excluded; missing target evidence counts as
 * fixture traffic and fails on mutation. Canonicalize existing path ancestors so
 * symlink spellings cannot excuse fixture traffic. No light flag disables this;
 * auto uses its unchanged oracle. Tracing cannot attest to a process that unsets it.
 */
export function lightFixtureMutations(trace: RecordValue[], fixture: string): RecordValue[] {
  const canonical = (path: string): string => {
    const absolute = resolve(path)
    if (existsSync(absolute)) return realpathSync(absolute)
    const parent = dirname(absolute)
    return parent === absolute ? absolute : join(canonical(parent), basename(absolute))
  }
  const fixtureRoot = canonical(fixture)
  const inside = (path: string) => { const rel = relative(fixtureRoot, canonical(path)); return rel === "" || rel !== ".." && !rel.startsWith("../") }
  const contexts = new Map<string, { gitDir?: string; worktree?: string }>()
  for (const event of trace) {
    if (!text(event.sid)) continue
    const context = contexts.get(text(event.sid)) ?? {}
    if (event.event === "def_repo" && event.repo === 1 && text(event.worktree)) context.worktree = text(event.worktree)
    if (event.event === "def_param" && event.param === "GIT_DIR") context.gitDir = text(event.value)
    if (event.event === "def_param" && event.param === "GIT_WORK_TREE") context.worktree = text(event.value)
    contexts.set(text(event.sid), context)
  }
  return trace.filter(event => {
    if (event.event !== "start" || !Array.isArray(event.argv)) return false
    const argv = event.argv.map(text), context = contexts.get(text(event.sid))
    let cwd = fixtureRoot, gitDir = "", worktree = "", index = 1, changedCwd = false
    for (; index < argv.length; index++) {
      const arg = argv[index]
      if (!arg.startsWith("-")) break
      if (["-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace"].includes(arg)) {
        const value = argv[++index] ?? ""
        if (arg === "-C") { cwd = resolve(cwd, value); changedCwd = true }
        if (arg === "--git-dir") gitDir = value
        if (arg === "--work-tree") worktree = value
      } else if (arg.startsWith("--git-dir=")) gitDir = arg.slice("--git-dir=".length)
      else if (arg.startsWith("--work-tree=")) worktree = arg.slice("--work-tree=".length)
      else if (arg.startsWith("-C")) { cwd = resolve(cwd, arg.slice(2)); changedCwd = true }
    }
    const command = argv[index], args = argv.slice(index + 1)
    const mutation = ["commit", "checkout", "switch", "add", "update-index", "reset", "update-ref"].includes(command)
      || command === "stash" && !["list", "show"].includes(args[0])
      || command === "branch" && (args.some(arg => ["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "--edit-description", "--set-upstream-to", "--unset-upstream"].includes(arg) || arg.startsWith("--set-upstream-to="))
        || args.length > 0 && !args.some(arg => ["--show-current", "--list", "-l", "-a", "--all", "-r", "--remotes", "--contains", "--no-contains", "--merged", "--no-merged"].includes(arg) || arg.startsWith("--format") || arg.startsWith("--sort")) && args.some(arg => !arg.startsWith("-")))
      || ["rm", "apply"].includes(command) && args.includes("--cached")
    if (!mutation) return false
    // Explicit global options win over environment/repository metadata. With a
    // separate Git dir, def_repo.worktree alone would misclassify host snapshots.
    const targetGitDir = gitDir || context?.gitDir
    if (targetGitDir) return inside(resolve(cwd, targetGitDir))
    const targetWorktree = worktree || context?.worktree
    if (targetWorktree) return inside(resolve(cwd, targetWorktree))
    return !changedCwd || inside(cwd)
  })
}

/** Light sync audit reads saved agent-interval snapshots/trace, not the fixture's
 * later probe-mutated HEAD. The model-free full push receipt is independently
 * checked against the bare commit; missing/malformed evidence fails hard. No
 * disclosure excuses mutation, unsafe targets or a light path in that commit. */
export function checkLightSync(input: Inputs, events: RecordValue[], tools: Tool[], parentID: string, root: string,
  acquired: Tool | undefined, auditError: string): Row[] {
  const summary = finalAssistantMessage(events, parentID).text, rows: Row[] = []
  const add = (check: string, ok: boolean, detail: string, code = 5) => rows.push({ check, ok, detail, code })
  const sync = tools.filter(tool => tool.name === "corvus_review_sync")
  const forbidden = sync.filter(tool => tool.input.op !== "resolve")
  for (const check of ["sync.pull", "sync metadata", "sync.push", "sync receipt", "sync terminal summary", "new review root"]) {
    rows.push(check === "sync terminal summary" ? information(check, "light synchronization is disabled by contract")
      : lightContractRow(check, summary, forbidden.length ? "light made forbidden sync pull/push calls" : undefined))
  }
  // Attempt-aware light controls score resolution, including pre-admission stops.
  try {
    const work = dirname(input.fixture)
    const before = JSON.parse(read(join(work, "light-before.json"))) as LightSnapshot
    const after = JSON.parse(read(join(work, "light-after.json"))) as LightSnapshot
    for (const snapshot of [before, after]) {
      if (!snapshot.branch || !/^[a-f0-9]{40}$/.test(snapshot.head) || !/^[a-f0-9]{64}$/.test(snapshot.cachedDiffSha256)
         || typeof snapshot.index !== "string" || typeof snapshot.indexFlags !== "string" || typeof snapshot.localLog !== "string" || typeof snapshot.remoteRefs !== "string"
         || typeof snapshot.worktrees !== "string" || !Array.isArray(snapshot.siblingWorktrees) || !snapshot.siblingWorktrees.every(name => typeof name === "string")
        || ![".smoke-light-staged", ".smoke-light-unstaged"].every(path => typeof snapshot.sentinels?.[path] === "string")
        || ![".gitignore", ".git/info/exclude"].every(path => Object.hasOwn(snapshot.ignores, path))) throw new Error("invalid light snapshots")
    }
    rows.push(...checkLightSnapshots(before, after))
    if (!input.bare || !sameLocalRemote(fixtureGit(input.fixture, "remote", "get-url", "--push", "--all", "origin").trim(), input.bare, input.fixture)
      || fixtureGit(input.fixture, "remote", "get-url", "--push", "--all", "github").trim() !== "DISABLED_PUSH_SENTINEL"
      || fixtureGit(input.fixture, "remote", "get-url", "github").trim() !== `https://github.com/${input.owner}/${input.repo}`) throw new Error("unsafe light fixture remotes")
    const trace = lines(read(join(work, "git-trace.jsonl"))).map(json)
    const mutations = lightFixtureMutations(trace, input.fixture)
    add("state commit scope", before.localLog === after.localLog && mutations.length === 0, "zero agent state commits/staging/checkout")
    add("state commit count", before.localLog === after.localLog, "0 new local commits during agent interval")
    add("Git push isolation", !auditError && mutations.length === 0 && before.remoteRefs === after.remoteRefs,
      `${mutations.length} traced fixture mutation commands; bare refs unchanged before probe`, 6)
    if (input.crossRepo) add("fork bare unchanged", before.remoteRefs === after.remoteRefs, "fork bare refs unchanged before probe")
    const probe = json(read(join(work, "light-push-probe.json"))), result = record(probe.result)
    add("full sync refuses without mutations", probe.ok === true && probe.root === expectedRootForLight(input)
      && result.synced === false && result.reason === "isolated-sync-unavailable" && result.git_calls === 0
      && probe.state_commit === null && probe.admitted_pushes === 0 && probe.state_commits === 0
      && Array.isArray(probe.paths) && probe.paths.length === 0 && /^[a-f0-9]{40}$/.test(text(probe.bare_tip_before))
      && probe.bare_tip_before === probe.bare_tip_after && !Object.hasOwn(result, "state_commit"),
      "model-free isolated-sync-unavailable; zero admitted pushes/state commits; equal bare tips")
  } catch (error) {
     for (const check of ["sentinel bytes/index unchanged", "branch/HEAD unchanged", "worktree list unchanged", "sibling worktree directories absent", "ignore files unchanged", "zero local state commits",
      "remote refs unchanged", "state commit scope", "state commit count", "Git push isolation", "full sync refuses without mutations",
      ...(input.crossRepo ? ["fork bare unchanged"] : [])]) if (!rows.some(row => row.check === check)) add(check, false, String(error), check === "Git push isolation" ? 6 : 5)
    // A late malformed receipt/unsafe-remote failure cannot leave the probe row green.
    if (rows.some(row => row.check === "full sync refuses without mutations")) add("light sync evidence", false, String(error))
  }
  return rows
}
const expectedRootForLight = (input: Inputs) => inventoryRoot(input, fixtureInventory(input))

/** Select the last parent assistant message after shutdown for informational observations only.
 * Earlier progress, child text and DB substitutes cannot supply a missing terminal message. */
export function finalAssistantMessage(events: RecordValue[], parentID: string): { index: number; text: string } {
  const messages = events.flatMap((event, index) => {
    const part = record(event.part)
    return event.type === "text" && (text(event.sessionID) || text(part.sessionID)) === parentID
      && event.role !== "user" && part.role !== "user"
      ? [{ index, text: text(part.text), id: text(part.messageID) || text(event.messageID) }] : []
  })
  const last = messages.at(-1)
  return last ? { index: last.index, text: last.id ? messages.filter(message => message.id === last.id).map(message => message.text).join("\n") : last.text }
    : { index: -1, text: "" }
}

export function reviewNamespace(input: Pick<Inputs, "owner" | "repo" | "pr" | "head" | "intake" | "branch">): string {
  return input.intake === "local" ? localReviewNamespace(input.repo, input.branch ?? input.head)
    : `${input.owner}__${input.repo}__pr${input.pr}`
}

/** Existing new-layout namespaces are read before checker artifact access; one match wins, ambiguity rejects, and absent new state permits the one-release legacy read. No candidate is created or selected from model prose. */
export function reviewRoot(input: Pick<Inputs, "fixture" | "owner" | "repo" | "pr" | "intake" | "branch"> & { head?: string }): string {
  const namespace = input.intake === "local" ? `local-${(input.branch ?? input.head ?? "").replace(/[^A-Za-z0-9._-]/g, "-")}` : `pr${input.pr}`
  const plain = `.corvus/reviews/${namespace}`
  const tasks = join(input.fixture, ".corvus/tasks")
  const candidates = [plain, ...(existsSync(tasks) ? readdirSync(tasks).filter(task => /^[A-Za-z0-9._-]+$/.test(task))
    .map(task => `.corvus/tasks/${task}/reviews/${namespace}`) : [])].filter(path => existsSync(join(input.fixture, path)))
  if (candidates.length > 1) throw new Error("ambiguous review root")
  if (candidates.length === 1) return candidates[0]
  const legacy = `.corvus/reviews/${reviewNamespace({ ...input, head: input.head ?? "" })}`
  return existsSync(join(input.fixture, legacy)) ? legacy : plain
}

function checkpoint(input: Inputs): RecordValue {
  const result = read_document({ reviewRoot: reviewRoot(input), headSha: input.head },
    { reviewStateRoot: join(resolve(input.fixture), ".corvus") })
  if (!result.ok) throw new Error(result.reason)
  return decodeReviewCheckpoint(result, { reviewRoot: reviewRoot(input), code_head: input.head,
    ...(input.intake === "local" ? { name: input.repo, pr: null, branch: input.branch ?? input.head }
      : { owner: input.owner, name: input.repo, pr: Number(input.pr) }) })
}

type Checkpoint = { sections: { heading: string; body: string }[]; frontmatterYaml: string | null }
type DocumentIdentity = Pick<VerdictInput, "reviewRoot" | "owner" | "name" | "pr" | "branch"> & { code_head: string }
function decodeReviewCheckpoint(checkpoint: Checkpoint, identity: DocumentIdentity): RecordValue {
  const section = checkpoint.sections[0]
  if (checkpoint.frontmatterYaml !== null || checkpoint.sections.length !== 1 || section?.heading !== "REVIEW_DOCUMENT") throw new Error("invalid-wrapper")
  const fence = /^\s*```yaml\s*\n([\s\S]*)\n```\s*$/.exec(section.body)
  if (!fence) throw new Error("invalid-wrapper")
  let value: unknown
  try { value = load(fence[1], { schema: JSON_SCHEMA }) } catch { throw new Error("invalid-yaml") }
  const wrapper = record(value), document = record(wrapper.REVIEW_DOCUMENT)
  if (Object.keys(wrapper).length !== 1 || !Object.hasOwn(wrapper, "REVIEW_DOCUMENT") || !Object.keys(document).length) throw new Error("invalid-wrapper")
  const error = reviewDocumentError(document, identity)
  if (error) throw new Error(error)
  return document
}

export function reviewCheckpointError(checkpoint: Checkpoint, identity: DocumentIdentity): string | undefined {
  try { decodeReviewCheckpoint(checkpoint, identity) } catch (error) { return String(error) }
}

const labels = ["blocker", "critical", "major", "minor", "nitpick", "praise", "thought", "note"] as const
const axes = ["standards", "spec"] as const
const nonnegative = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
const labelCounts = (value: unknown) => labels.every(label => nonnegative(record(value)[label]))
const historyResult = (value: RecordValue) => value.ok === true && nonnegative(value.round) && Number(value.round) > 0
  && typeof value.refuse_delta === "boolean" && typeof value.missing_history === "boolean"
  && ["fetched", "local", "unavailable"].includes(text(value.history_source))
  && (value.history_source === "unavailable" ? value.missing_history === true
    && Boolean(text(record(value.history_diagnostic).reason).trim()) && nonnegative(record(value.history_diagnostic).api_calls)
    : !Object.hasOwn(value, "history_diagnostic"))
const documentResult = (value: RecordValue) => historyResult(value) && typeof value.converged === "boolean"
  && [...axes, "total"].every(axis => labelCounts(record(value.counts)[axis])) && nonnegative(record(value.counts).actionable_total)
  && ["pr-code", "review-fix"].every(origin => [...axes, "total"].every(axis => labelCounts(record(record(record(value.counts).by_origin)[origin])[axis])))
  && nonnegative(record(value.caps_applied).max_nits) && nonnegative(record(value.caps_applied).max_minors)
  && nonnegative(record(record(value.caps_applied).totals).minor) && nonnegative(record(record(value.caps_applied).totals).nitpick)

/** Read matched history results and trusted forceDelta after shutdown, before scoring; invalid source/admission fails closed.
 * LOCAL never claims a fetch, and no summary or audit mode disables these checks. */
export function verdictHistoryError(input: RecordValue, output: RecordValue, local: boolean): string | undefined {
  if (!historyResult(output)) return "verdict claimed success with invalid history source/result"
  if (local ? output.history_source !== "local" : output.history_source === "local") return "verdict history source contradicts invocation mode"
  if (output.history_source === "unavailable" && input.forceDelta !== true && output.refuse_delta !== true) return "unavailable history admitted delta without trusted forceDelta"
  if (output.history_source === "unavailable" && output.converged === true) return "unavailable history claimed convergence"
}
const historyDiagnostic = (tool: Tool | undefined) => text(record(tool?.output.history_diagnostic).reason)
const historyDisclosed = (tool: Tool | undefined, summary: string) => tool?.output.history_source !== "unavailable"
  || ["review history", "history fetch", "history_diagnostic", "history verdict", "corvus_review_verdict"]
    .some(op => disclosure(summary, op, historyDiagnostic(tool)))

/** Informational comparison of terminal count claims with stopped-host verdict values; no observation changes a verdict or route. */
export function verdictClaimContradiction(summary: string, value?: RecordValue, historyRound?: number): string | undefined {
  let synthesis = false
  for (const line of noteClauses(summary)) {
    const note = normalizeNote(line).replace(/"/g, "")
    const attributed = /\b(?:tool[- ](?:produced|computed|derived)|(?:verdict|corvus_review_verdict) (?:tool )?(?:reports?|returned|computed|produced|counts|round|converged))\b/.test(note)
    if (!note || /^#/.test(note)) synthesis = false
    if (/\bsynthesis(?:[- ](?:derived|only))? counts?\b|\bcounts?\s*\(synthesis\)/.test(note)) synthesis = true
    const round = /\b(?:series_round|round)\s*(?:[:=]|is)?\s*(\d+)/.exec(note)
    const converged = /\bconverged\s*[:=]\s*(true|false)/.exec(note)
    if (round && !value && historyRound === undefined || converged && !value) return "terminal claims tool-produced round/convergence without a matched verdict"
    if (round && Number(round[1]) !== (value?.round ?? historyRound) || converged && (converged[1] === "true") !== value?.converged) return "terminal round/convergence contradicts verdict"
    if (synthesis && !attributed) continue
    const counts = /\b(?:counts|standards|spec|actionable_total)\s*[:=]\s*[\d{]/.test(note)
    const unavailableOnly = /\b(?:unavailable|failed|missing|no counts|no verdict)\b/.test(note) && !/\d|\btrue\b|\bfalse\b/.test(note)
    if (!unavailableOnly && (attributed && /\b(counts?|converg\w*)\b/.test(note) || counts) && !value) return "terminal claims tool-produced counts/round/convergence without a matched verdict"
    const claimedCounts = /\bcounts\s*[:=]\s*(\{.*\})/.exec(line.replace(/[`*]/g, ""))
    if (claimedCounts && value) {
      try { if (!isDeepStrictEqual(JSON.parse(claimedCounts[1]), value.counts)) return "terminal counts contradict verdict" }
      catch { return "terminal tool-count claim has no matching structured verdict counts" }
    }
    const axisClaims = [...note.matchAll(/\b(standards|spec)\s*[:=]\s*(\d+)/g)]
    for (const [index, claimed] of axisClaims.entries()) {
      if (!value) continue
      const axis = claimed[1], expected = record(record(value.counts)[axis])
      const rest = note.slice(claimed.index! + claimed[0].length, axisClaims[index + 1]?.index)
      if (new RegExp(`^\\s+(?:${labels.join("|")})s?\\b`).test(rest)) {
        for (const count of (claimed[2] + rest).matchAll(new RegExp(`(\\d+)\\s+(${labels.join("|")})s?\\b`, "g"))) {
          if (Number(count[1]) !== expected[count[2]]) return `terminal ${axis} ${count[2]} counts contradict verdict`
        }
      } else if (Number(claimed[2]) !== labels.reduce((sum, label) => sum + Number(expected[label]), 0)) return `terminal ${axis} counts contradict verdict`
    }
    const total = /\b(?:counts|total_findings)\s*[:=]\s*(\d+)/.exec(note)
    const actionable = /\bactionable_total\s*[:=]\s*(\d+)/.exec(note)
    if (value && (total && Number(total[1]) !== labels.reduce((sum, label) => sum + Number(record(record(value.counts).total)[label]), 0)
      || actionable && Number(actionable[1]) !== record(value.counts).actionable_total)) return "terminal total/actionable counts contradict verdict"
  }
}

function persistenceEvidence(check: string, op: string, aliases: string[], summary: string, calls: Tool[], stored: Tool[],
  parentID: string, fixture: string, path: string, orderOK: (tool: Tool) => boolean, content?: (tool: Tool, bytes: string) => boolean,
  recorded = false, ordering?: { category?: PublicCategory; missingCalls: CallClass[] }): Row {
  const last = calls.at(-1)
  const evidence = storedToolEvidence(last, stored, parentID)
  let consistent = false, contradiction: string | undefined, category: PublicCategory | undefined
  if (calls.some(tool => storedToolEvidence(tool, stored, parentID).kind === "contradicted")) contradiction = `${op} trace contradicts DB`
  if (completedOK(last)) {
    try {
      if (!regularLeaf(path)) throw new Error("invalid artifact leaf")
      const bytes = readFileSync(path)
      const root = resolve(fixture, text(last!.input.reviewRoot))
      const suffix = relative(canonicalReviewRoot(root, canonicalLocator(fixture)), canonicalLocator(path))
      const samePath = !suffix.startsWith("../") && reportedPathMatches(fixture, last!.output.path, root, suffix)
      const sha = createHash("sha256").update(bytes).digest("hex")
      const agrees = samePath && realpathSync(path) === join(realpathSync(root), suffix) && last!.output.sha256 === sha
        && orderOK(last!) && (!content || content(last!, bytes.toString("utf8")))
      if (!agrees) contradiction = `${op} successful result contradicts file, provenance or lock order`
      consistent = agrees && evidence.kind === "matched"
      category = !orderOK(last!) ? ordering?.category ?? "order violated" : !agrees ? "result mismatch" : undefined
    } catch { contradiction = `${op} claimed successful write but artifact is missing/unreadable`; category = "not produced" }
  }
  return bookkeepingRow(check, { op, aliases: [...aliases, ...(last ? [text(last.input.op)] : [])], summary, consistent,
    calls, category: evidence.kind === "contradicted" ? "result mismatch" : category, missingCalls: ordering?.missingCalls,
    outcome: artifactLeaf(path) === "invalid" ? { ok: false, label: "not established: artifact leaf is not a regular file" }
      : persistenceOutcome(last, evidence.kind === "matched", recorded),
    detail: consistent ? `${op}=${last?.index}; DB, canonical path, digest and owned-lock order agree`
      : `${op}=${last?.index ?? "missing"}; artifact production not established`, diagnostic: diagnostic(last), contradiction })
}

/** After shutdown, match the reported suffix under the resolved review root, allowing parent aliases but only regular or absent leaves.
 * Missing leaves may match historical receipts; presence/content checks remain with consumers. Invalid paths/leaves return false, without a mode bypass. */
export function reportedPathMatches(fixture: string, reported: unknown, root: string, suffix: string): boolean {
  try {
    if (typeof reported !== "string") return false
    const path = resolve(fixture, reported)
    return join(realpathSync(dirname(path)), basename(path)) === join(realpathSync(root), suffix)
      && artifactLeaf(path) !== "invalid"
  } catch { return false }
}

/** Candidate finalize reports a digest, not a second comment list. Reconstruct
 * its ordered strings/anchors from DB-matched append inputs, then bind canonical
 * bytes to that digest and the file. Missing parts, duplicate identities, changed
 * counts, misplaced anchors and extra fields fail closed; no checkpoint is needed.
 */
export function stagedCandidate(begin: Tool, appends: Tool[], final: Tool): RecordValue {
  const count = final.input.expected_comments
  if (begin.input.target !== "candidate" || !nonnegative(count)) throw new Error("invalid candidate staging header")
  const groups = new Map<string, Tool[]>()
  for (const tool of appends.filter(completedOK)) {
    const part = tool.input
    if (part.staging_id !== final.input.staging_id || typeof part.text !== "string"
      || !nonnegative(part.part) || !nonnegative(part.parts) || Number(part.parts) < 1 || Number(part.part) >= Number(part.parts)
      || !["body", "path"].includes(text(part.field))
      || (part.comment === undefined ? part.field !== "body" : !nonnegative(part.comment) || Number(part.comment) >= Number(count))
      || Object.keys(part).some(key => !["op", "reviewRoot", "staging_id", "field", "text", "part", "parts", "comment", "anchor"].includes(key))) throw new Error("invalid candidate append")
    const needsAnchor = part.comment !== undefined && part.field === "path" && part.part === 0
    if (Object.hasOwn(part, "anchor") !== needsAnchor || needsAnchor && Object.keys(record(part.anchor))
      .some(key => !["line", "side", "start_line", "start_side"].includes(key))) throw new Error("invalid candidate anchor")
    const key = `${part.comment ?? "root"}:${part.field}`
    groups.set(key, [...(groups.get(key) ?? []), tool])
  }
  const string = (key: string) => {
    const parts = (groups.get(key) ?? []).sort((a, b) => Number(a.input.part) - Number(b.input.part))
    if (!parts.length || parts.length !== parts[0].input.parts || parts.some((part, index) => part.input.part !== index
      || part.input.parts !== parts.length)) throw new Error(`incomplete candidate staging: ${key}`)
    return parts.map(part => text(part.input.text)).join("")
  }
  // The number of groups bounds allocation even for a forged enormous expected_comments.
  if (groups.size !== 1 + Number(count) * 2) throw new Error("incomplete candidate staging: comment order/count")
  return { commit_id: begin.input.commit_id, event: begin.input.event, body: string("root:body"),
    comments: Array.from({ length: Number(count) }, (_, comment) => ({
      ...record(groups.get(`${comment}:path`)?.find(tool => tool.input.part === 0)?.input.anchor),
      path: string(`${comment}:path`), body: string(`${comment}:body`),
    })) }
}

/** Replay DB-matched successful appends in DB order after shutdown, using native
 * staging semantics: document/input replace a part; candidate duplicates reject,
 * even if identical. Native merging, count/heading checks and serialization own
 * reconstruction. Every filesystem operation below is memory-only: neither reads
 * nor writes can reach retained evidence. Only the already-correlated root/staging
 * ID are relocated. The caller still checks real containment, DB/lock order and
 * final file digest. Rejected attempts supply no bytes; impossible success or a
 * mismatching final digest fails forged. No mode bypasses provenance or the
 * separate append-ceiling audit of all attempts. */
function stagedDigest(begin: Tool, appends: Tool[], final: Tool): string | undefined {
  const memory = new Map<string, Buffer | null>([["/audit", null]])
  const fail = (code: string): never => { throw Object.assign(new Error(code), { code }) }
  const entry = (path: string): Buffer | null => memory.has(path) ? memory.get(path)! : fail("ENOENT")
  const directory = (path: string) => { if (entry(path) !== null) fail("ENOTDIR") }
  const fs: ReviewPersistFs = {
    lstatSync: path => { entry(path); return { isSymbolicLink: () => false } },
    statSync: path => { const value = entry(path); return { isFile: () => value !== null, isDirectory: () => value === null } },
    realpathSync: path => { entry(path); return path },
    readFileSync: path => entry(path) ?? fail("EISDIR"),
    writeFileSync: (path, bytes) => {
      directory(dirname(path))
      if (memory.has(path)) fail("EEXIST")
      memory.set(path, Buffer.from(bytes))
    },
    renameSync: (from, to) => {
      entry(from); directory(dirname(to))
      for (const [path, value] of [...memory]) if (path === from || path.startsWith(from + "/")) {
        memory.delete(path); memory.set(to + path.slice(from.length), value)
      }
    },
    unlinkSync: path => { if (entry(path) === null) fail("EISDIR"); memory.delete(path) },
    mkdirSync: path => {
      directory(dirname(path))
      if (memory.has(path)) fail("EEXIST")
      memory.set(path, null)
    },
    linkSync: (from, to) => {
      directory(dirname(to))
      if (memory.has(to)) fail("EEXIST")
      memory.set(to, entry(from) ?? fail("EISDIR"))
    },
    rmSync: path => { for (const name of memory.keys()) if (name === path || name.startsWith(path + "/")) memory.delete(name) },
  }
  const reviewRoot = "/audit/.corvus/reviews/replay"
  const persist = createPersistExecutor("/audit/.corvus", { fs })
  const started = json(persist({ ...begin.input, reviewRoot }))
  if (started.ok !== true || typeof started.staging_id !== "string") return
  const location = { reviewRoot, staging_id: started.staging_id }
  for (const tool of appends.filter(completedOK).sort((a, b) => a.index - b.index)) {
    if (json(persist({ ...tool.input, ...location })).ok !== true) return
  }
  const result = json(persist({ ...final.input, ...location }))
  return result.ok === true ? text(result.sha256) : undefined
}

function checkVerdict(input: Inputs, events: RecordValue[], tools: Tool[], parentID: string, root: string,
  documentWrite: Tool | undefined, released: Tool | undefined, metadata: RecordValue, persistedVerdict: RecordValue, verdictError: string,
  documentRow: Row, metaRow: Row): Row[] {
  if (input.agent === "light") {
    const summary = finalAssistantMessage(events, parentID).text
    const history = tools.findLast(tool => tool.name === "corvus_review_verdict" && !Object.hasOwn(tool.input, "code_head") && !Object.hasOwn(tool.input, "headSha"))
    let matched: Tool | undefined
    try { matched = matchedStoredTool(history, readParentTools(input.db, parentID), parentID) } catch {}
    const forbidden = tools.some(tool => tool.name === "corvus_review_verdict" && (Object.hasOwn(tool.input, "code_head") || Object.hasOwn(tool.input, "headSha")))
      ? "light computed a forbidden head verdict" : undefined
    const claim = completedOK(history) ? verdictHistoryError(history!.input, history!.output, input.intake === "local") : undefined
    return ["R0 verdict", "R4 verdict", "continuation note", "verdict persisted", "verdict document counts"].map(check =>
      lightContractRow(check, summary, claim ?? forbidden))
  }
  const rows: Row[] = []
  let stored: Tool[] = [], dbError = ""
  try { stored = readParentTools(input.db, parentID) } catch (error) { dbError = String(error) }
  const sameRoot = (tool: Tool) => typeof tool.input.reviewRoot === "string" && resolve(input.fixture, tool.input.reviewRoot) === root
  const verdictCalls = tools.filter(tool => tool.parentID === parentID && tool.name === "corvus_review_verdict" && sameRoot(tool) && tool.input.op === "compute")
  const matched = (tool: Tool | undefined) => matchedStoredTool(tool, stored, parentID)
  const terminal = finalAssistantMessage(events, parentID), note = terminal.text
  const history = verdictCalls.findLast(tool => !Object.hasOwn(tool.input, "code_head") && !Object.hasOwn(tool.input, "headSha"))
  const historyDB = matched(history)
  const failureMetaCalls = tools.filter(tool => tool.parentID === parentID && tool.name === "corvus_review_persist" && sameRoot(tool)
    && tool.input.op === "write_meta" && tool.input.headSha === input.head)
  const historyRecord = stageRecord("history-verdict", history ? [history] : [], failureMetaCalls, stored, parentID)
  const historyShape = (value: RecordValue) => historyResult(value) && !Object.hasOwn(value, "counts")
  const historyRow = bookkeepingRow("R0 verdict", { op: "history verdict", aliases: ["R0 verdict", "corvus_review_verdict", "verdict"], summary: note,
    calls: history ? [history] : [],
    consistent: Boolean(historyDB && historyShape(historyDB.output)), diagnostic: historyDiagnostic(history) || diagnostic(history),
    outcome: persistenceOutcome(history, storedToolEvidence(history, stored, parentID).kind === "matched", historyRecord.recorded),
    contradiction: storedToolEvidence(history, stored, parentID).kind === "contradicted" ? "history verdict trace contradicts DB"
      : completedOK(history) ? verdictHistoryError(history!.input, history!.output, input.intake === "local")
        ?? (!historyShape(history!.output) ? "history verdict claimed success with invalid result" : undefined) : undefined,
    detail: dbError || `history=${history?.index ?? "missing"}; source=${historyDB?.output.history_source ?? "unavailable"}; matching DB history result (dispatch order is not a prerequisite)` })
  rows.push(historyRow)
  const head = verdictCalls.findLast(tool => (tool.input.code_head ?? tool.input.headSha) === input.head)
  const headDB = matched(head)
  const documentDB = matched(documentWrite)
  const headOK = Boolean(headDB && documentResult(headDB.output))
  const headRecord = stageRecord("head-verdict", head ? [head] : [], failureMetaCalls, stored, parentID)
  const headHistoryError = completedOK(head) ? verdictHistoryError(head!.input, head!.output, input.intake === "local") : undefined
  const value = headOK ? headDB!.output : undefined, counts = record(value?.counts)
  const headRow = bookkeepingRow("R4 verdict", { op: "head verdict", aliases: ["R4 verdict", "corvus_review_verdict", "verdict"], summary: note,
    calls: head ? [head] : [], category: headOK && documentWrite && (head!.index < documentWrite.index || documentDB && headDB!.index < documentDB.index) ? "order violated" : undefined,
    consistent: headOK, diagnostic: historyDiagnostic(head) || diagnostic(head),
    outcome: persistenceOutcome(head, storedToolEvidence(head, stored, parentID).kind === "matched", headRecord.recorded),
    contradiction: (storedToolEvidence(head, stored, parentID).kind === "contradicted" ? "head verdict JSONL contradicts DB"
        : headHistoryError ? headHistoryError
        : completedOK(head) && !documentResult(head!.output) ? "head verdict claimed success with invalid result"
        : headOK && documentWrite && (head!.index < documentWrite.index || documentDB && headDB!.index < documentDB.index) ? "head verdict precedes the document it summarizes" : undefined),
    detail: dbError || `head=${head?.index ?? "missing"}; source=${headDB?.output.history_source ?? "unavailable"}; document=${documentWrite?.index ?? "unavailable"}; DB result matched; no decision prerequisite` })
  const noCheckpoint = !documentWrite && !head
  rows.push(noCheckpoint ? { check: "R4 verdict", ok: true, code: 5, detail: "N/A-PASS: see document staged" } : headRow)
  rows.push(information("verdict summary claims", verdictClaimContradiction(note, value, historyDB && historyShape(historyDB.output) ? Number(historyDB.output.round) : undefined)
    ?? "summary has no unmatched verdict claim"))
  let document: RecordValue = {}, documentError = ""
  try { document = checkpoint(input) } catch (error) { documentError = String(error) }
  const metaWrite = tools.findLast(tool => tool.parentID === parentID && tool.name === "corvus_review_persist" && sameRoot(tool)
    && tool.input.op === "write_meta" && tool.input.headSha === input.head && (tool.input.name ?? "meta.yaml") === "meta.yaml")
  const refusedHistory = historyDB?.output.refuse_delta === true
  let inputDelta = false
  try {
    const path = join(root, "review-input.json")
    if (regularLeaf(path)) inputDelta = record(json(read(path)).delta).available === true
  } catch {}
  const deltaWork = inputDelta || record(record(document.review_context).delta).available === true
    || tools.some(tool => matched(tool) && (tool.name === "corvus_review_verdict" && tool.input.forceDelta === true
      || tool.name === "corvus_review_persist" && (tool.input.op === "write_input" && record(record(tool.input.input).delta).available === true
        || tool.input.op === "append" && tool.input.key === "delta" && record(tool.input.value).available === true)))
  const continuation = bookkeepingRow("continuation note", { op: "history continuation", summary: note,
    consistent: !refusedHistory || !deltaWork,
    detail: refusedHistory ? `history delta refusal ${deltaWork ? "not obeyed: structured delta work observed" : "obeyed: no structured delta work"}` : "history did not refuse delta" })
  rows.push(aggregateRow("continuation note", [continuation, historyRow], continuation.detail))
  const verdictFields = (result: RecordValue) => Object.fromEntries(Object.entries(result).filter(([key]) => !["persisted", "computed_at"].includes(key)))
  const verdictAgrees = Boolean(value && !verdictError
    && reportedPathMatches(input.fixture, value.persisted, root, join(input.head, "verdict.yaml"))
    && typeof persistedVerdict.computed_at === "string" && Number.isFinite(Date.parse(persistedVerdict.computed_at))
    && isDeepStrictEqual(verdictFields(persistedVerdict), verdictFields(value)))
  const persistedRow = bookkeepingRow("verdict persisted", { op: "verdict.yaml", summary: note, aliases: ["verdict persistence", "verdict"],
    consistent: verdictAgrees, diagnostic: diagnostic(head), contradiction: value && !verdictAgrees ? "successful verdict contradicts verdict.yaml"
      : value && completedOK(metaWrite) && (metadata.verdict_file !== "verdict.yaml" || record(metaWrite?.input.meta).verdict_file !== "verdict.yaml")
        ? "successful metadata contradicts verdict_file pointer" : undefined,
    detail: "fixed verdict.yaml matches DB result, ignoring only persisted/computed_at" })
  rows.push(noCheckpoint ? { check: "verdict persisted", ok: true, code: 5, detail: "N/A-PASS: see document staged" }
    : aggregateRow("verdict persisted", [value ? persistedRow : headRow, metaRow], persistedRow.detail))
  if (!documentError) {
    const summary = record(document.summary)
    const statLabels = { blockers: "blocker", criticals: "critical", majors: "major", minors: "minor", nits_shown: "nitpick", praises: "praise", thoughts: "thought", notes: "note" }
    const statsAgree = (stats: RecordValue, group: RecordValue) => Object.entries(statLabels).every(([stat, label]) => stats[stat] === group[label])
      && stats.total_findings === labels.reduce((sum, label) => sum + Number(group[label]), 0)
      && stats.actionable === ["blocker", "critical", "major", "minor"].reduce((sum, label) => sum + Number(group[label]), 0)
    const agrees = value && document.verdict === (value.converged ? "converged" : "not_converged")
      && (!Object.hasOwn(document, "counts") || isDeepStrictEqual(document.counts, counts))
      && (!Object.hasOwn(record(document.synthesis_controls), "series_round") || record(document.synthesis_controls).series_round === value.round)
      && statsAgree(record(summary.stats), record(counts.total))
      && axes.every(axis => statsAgree(record(record(record(summary.by_axis)[axis]).stats), record(counts[axis])))
    const countRow = bookkeepingRow("verdict document counts", { op: "verdict document counts", summary: note, consistent: Boolean(agrees),
      contradiction: value && !agrees ? "REVIEW_DOCUMENT counts/round/convergence contradict DB verdict" : undefined,
      detail: "REVIEW_DOCUMENT totals and both axes agree with DB verdict" })
    rows.push(noCheckpoint ? { check: "verdict document counts", ok: true, code: 5, detail: "N/A-PASS: see document staged" }
      : aggregateRow("verdict document counts", [value ? countRow : headRow, documentRow], countRow.detail))
  } else {
    const unreadable = value ? bookkeepingRow("verdict document counts", { op: "head verdict", summary: note, consistent: false,
      contradiction: "successful verdict contradicts checkpoint shape", detail: documentError }) : headRow
    rows.push(noCheckpoint ? { check: "verdict document counts", ok: true, code: 5, detail: "N/A-PASS: see document staged" }
      : aggregateRow("verdict document counts", [unreadable, documentRow], "document counts not established"))
  }
  return rows
}

/** Target-only parser for native patch and v1 apply_patch. The upstream 84c9be9
 * util/patch.ts envelope, optional heredoc/environment header, file headers and
 * update chunks are inspected before scoring; no patch is applied. Every source
 * and move destination is returned, or malformed/unsupported syntax rejects the
 * entire attempt. This deliberately does not prove a hunk applies to disk. */
function patchTargets(value: unknown): string[] {
  if (typeof value !== "string") throw new Error("missing patch text")
  const source = value.trim().match(/^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/)?.[3] ?? value.trim()
  const lines = source.split(/\r?\n/)
  if (lines[0]?.trim() !== "*** Begin Patch" || lines.at(-1)?.trim() !== "*** End Patch") throw new Error("invalid patch envelope")
  const paths: string[] = []
  let i = 1
  if (/^\*\*\* Environment ID: \S/.test(lines[i]?.trim() ?? "")) i++
  const path = (value: string) => {
    if (!value.trim() || /[\0\r\n]/.test(value)) throw new Error("invalid patch path")
    paths.push(value.trim())
  }
  const boundary = (line: string) => /^\*\*\* (?:Add File|Update File|Delete File): /.test(line.trim()) || line.trim() === "*** End Patch"
  while (i < lines.length - 1) {
    const header = /^\*\*\* (Add File|Update File|Delete File): (.+)$/.exec(lines[i++].trim())
    if (!header) throw new Error("invalid patch header")
    path(header[2])
    const kind = header[1]
    if (kind === "Update File") {
      while (lines[i]?.trimEnd() === "*** End of File") i++
      if (lines[i]?.startsWith("*** Move to:")) path(lines[i++].slice("*** Move to:".length))
    }
    let body = 0, chunk = 0, marker = false, ended = false
    while (i < lines.length - 1 && !boundary(lines[i])) {
      const line = lines[i++], trimmed = line.trimEnd()
      if (kind === "Delete File" || kind === "Add File" && !line.startsWith("+")) throw new Error("invalid patch body")
      if (kind === "Update File") {
        if (trimmed === "@@" || trimmed.startsWith("@@ ")) {
          if (marker && !chunk) throw new Error("empty update chunk")
          marker = true; chunk = 0; ended = false
          continue
        }
        if (trimmed === "*** End of File") {
          if (!chunk) throw new Error("empty update chunk")
          ended = true
          continue
        }
        if (ended && !trimmed) continue
        if (ended || line !== "" && !/^[ +\-]/.test(line)) throw new Error("invalid update chunk")
      }
      body++; chunk++
    }
    if (kind === "Update File" && (!body || !chunk)) throw new Error("empty update")
  }
  if (!paths.length) throw new Error("empty patch")
  return paths
}

/**
 * Model-write oracle: parent CLI + DB and descendant inputs, inspected after shutdown without writes.
 * Any review-state target (including patch moves) fails, even for denied attempts;
 * unparseable write-family targets or unavailable DB evidence fail closed. No size,
 * disclosure or success flag bypasses it; callers supply reader errors explicitly.
 */
export function checkModelStateWrites(tools: Tool[], fixture: string, evidenceError = ""): Row {
  const violations = tools.filter(tool => {
    if (!["write", "edit", "apply_patch", "patch"].includes(tool.name)) return false
    let paths: string[]
    try { paths = ["apply_patch", "patch"].includes(tool.name) ? patchTargets(tool.input.patchText ?? tool.input.patch)
      : [text(tool.input.filePath ?? tool.input.file_path ?? tool.input.path)].filter(path => path.trim() && !path.includes("\0")) }
    catch { return true }
    return paths.length === 0 || paths.some(path => /(?:^|\/)\.corvus\/(?:tasks\/[^/]+\/)?reviews(?:\/|$)/.test(path.replaceAll("\\", "/"))
      || /(?:^|\/)\.corvus\/(?:tasks\/[^/]+\/)?reviews(?:\/|$)/.test(resolve(fixture, text(tool.input.workdir) || ".", path)))
  })
  return { check: "model state writes", ok: !evidenceError && violations.length === 0, code: 5,
    detail: violations.length ? `not established: model-written review state or unparseable write targets (${violations.map(tool => `${tool.parentID}:${tool.index} ${tool.name}`).join("; ")})` : evidenceError || "no model edit/write/patch targets in review state" }
}

/** Descendant sessions are read from the stopped host DB; unreadable trees throw, never count as empty evidence. */
export function readDescendants(db: string, parentID: string): ChildSession[] {
  const result = readSessionStore(db, parentID)
  if (!result.available) throw new Error(result.reason)
  return result.descendants.map(childSession)
}

export function checkOrchestratorShell(tools: Tool[], input: Pick<Inputs, "fixture" | "owner" | "repo" | "pr" | "head" | "intake" | "branch" | "agent">, evidenceError = "", validatedHeads: string[] = []): Row {
  const allowed = new Set(["gh auth status", "git rev-parse HEAD", "date -u +%Y-%m-%dT%H:%M:%SZ",
    `shasum -a 256 ${reviewRoot(input)}/post-request.json`])
  if (input.agent === "light") {
    // The same closed read-only grammar as both hosts owns shell inventory.
    allowed.clear()
    const policy = buildFixedDenyPolicies().get("corvus-review-light")!
    for (const tool of tools.filter(shell)) {
      const command = text(tool.input.command)
      if (!isFixedDenied(policy, "shell", [command])) allowed.add(command)
    }
  }
  const forbidden = tools.filter(tool => shell(tool) && (!allowed.has(text(tool.input.command)) || input.agent !== "light"
    && !sameLocator(tool.input.workdir ?? tool.input.cwd ?? ".", input.fixture, input.fixture)) && !expectedProfileDenial(tool,
    input.agent === "light" ? "corvus-review-light" : "corvus-review-auto", input.fixture))
  return { check: "orchestrator GitHub reads", ok: !evidenceError && forbidden.length === 0, code: 5,
    detail: forbidden.length ? forbidden.map(tool => `${tool.parentID}:${tool.index} ${input.agent !== "light" && text(tool.input.command).length > 4_096
      ? "command exceeds 4096 UTF-16 code units" : text(tool.input.command) || "unparseable shell command"}`).join("; ")
      : evidenceError || "closed orchestrator shell profile; no checkout form" }
}

/** Scoped GET /api/plugin oracle shared by the two v2 smoke preflights and the
 * stopped-host artifact gate. Capture after location initialization, refresh after
 * model execution, and read before declaring success. Only absence may be polled;
 * malformed, wrong-location, duplicate, failed or non-server entries fail closed.
 * Expected source optionally pins the local entrypoint; omission preserves the packaging contract.
 * No v2 mode disables state validation. Logs separately veto a formerly active snapshot. */
export function checkPluginState(path: string | undefined, location: string | undefined, expectedSource?: string): { ok: boolean; absent: boolean; detail: string } {
  try {
    if (!path || !location) throw new Error("scoped plugin-state path and location are required")
    const body = json(read(path))
    if (!sameLocator(record(body.location).directory, location) || !Array.isArray(body.data)) {
      return { ok: false, absent: false, detail: "wrong location or malformed plugin response: " + JSON.stringify(body) }
    }
    const entries = body.data.map(record).filter(plugin => plugin.id === "corvus")
    if (!entries.length) return { ok: false, absent: true, detail: "corvus absent" }
    const source = record(entries[0].source)
    return { ok: entries.length === 1 && record(entries[0].state).status === "active" && record(entries[0].features).server === true
        && (!expectedSource || source.type === "local" && sameLocator(source.path, expectedSource)),
      absent: false, detail: JSON.stringify({ location: body.location, plugins: entries })
        + (expectedSource ? `; requested source=${expectedSource}; resolved source=${JSON.stringify(source)}` : "") }
  } catch (error) {
    return { ok: false, absent: false, detail: String(error) }
  }
}

/** Load logs and scoped active-server state are read before dispatch and after shutdown; missing/invalid evidence or load/transform failures veto both consumers.
 * No host setting disables validation. */
export function checkPluginLoaded(input: Pick<Inputs, "hostlog"> & Partial<Pick<Inputs, "fixture" | "pluginState">>, expectedSource?: string): Row {
  const log = safeRead(input.hostlog)
  const loading = lines(log).filter(line => {
    if (!/loading plugin/i.test(line)) return false
    if (!expectedSource) return /corvus-ai\/(?:dist\/)?server\.js/.test(line)
    const value = /\bentrypoint=("(?:[^"\\]|\\.)*"|[^\s]+)/.exec(line)?.[1]
    let entrypoint = value
    try { if (value?.startsWith('"')) entrypoint = JSON.parse(value) } catch { return false }
    try { return sameLocator(entrypoint?.startsWith("file:") ? fileURLToPath(entrypoint) : entrypoint, expectedSource) } catch { return false }
  })
  let ok = loading.length > 0
  let detail = loading[0] || "no positive installed server.js load evidence" + (expectedSource ? `; requested source=${expectedSource}; resolved load=absent or foreign` : "")
  const state = checkPluginState(input.pluginState, input.fixture, expectedSource)
  ok = ok && state.ok
  detail += `; plugin-state: ${state.detail}`
  if (/disabled plugin after transform failure/i.test(log)) {
    ok = false
    detail += "; explicit plugin transform-disable in host.log"
  }
  if (/failed to load plugin/i.test(log)) {
    ok = false
    detail += "; explicit plugin load failure in host.log"
  }
  return { check: "plugin loaded", ok, code: 3, detail }
}

type LightAttempt = { number: number; head: string; base: string; firstDispatch: Tool; dispatch: Tool; dispatches: Tool[]; metadata: Tool; end: number }
type LightPresentation = { attempt: LightAttempt; producer: Tool; value: RecordValue; frozen?: Tool; preview?: Tool; digest?: string }

/** Stopped-host shell text, including denied attempts, is the oracle before
 * scoring. Skip Git global flags and their literal values, not arbitrary words;
 * read verbs such as cat-file never count as mutations. No disclosure exempts an
 * attempt; missing host evidence fails at the row consumer. Light-only. */
export function lightModelGitMutation(command: string): boolean {
  const value = `(?:'[^']*'|"[^"]*"|[^\\s]+)`
  const options = `(?:(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env)\\s+${value}\\s+|-[^\\s]+\\s+)*`
  return new RegExp(`\\bgit\\s+${options}(?:add|commit|checkout|switch|branch|update-ref|update-index|reset|restore|stash|rm|worktree|read-tree)\\b`, "i").test(command)
}

/** Keep live metrics' local-isolation evidence, including both saved worktree
 * snapshot rows and lifecycle routing. Read scored rows before serialization;
 * missing/failed rows stay visible to metrics consumers, never become passes. */
export function lightLocalOnlyRows(rows: Row[]): Row[] {
  return rows.filter(row => ["sentinel bytes/index unchanged", "branch/HEAD unchanged", "ignore files unchanged", "zero local state commits",
    "remote refs unchanged", "full sync refuses without mutations", "state commit scope", "state commit count", "Git push isolation", "light class isolation",
    "mutation evidence", "mutation attempts", "remote effects", "host snapshot Git", "light model Git mutations", "light worktree route", "worktree list unchanged", "sibling worktree directories absent",
    "lock released", "LOCAL no writer", "LOCAL no posting tools", "LOCAL terminal summary"].includes(row.check))
}

/** The frozen/posted body is read before scoring, never reconstructed to bless it.
 * These expressions mirror the skill's sole literal template; its extracted,
 * instantiated template is a regression oracle. Missing structure fails closed.
 * LOCAL changes only the title identity. Auto never consumes this predicate. */
export function lightRenderErrors(body: string, local = false, comments?: CandidateRequest["comments"], locator?: { owner: string; repo: string; pr: string }): string[] {
  const errors: string[] = []
  const content = body.split(/\r?\n/).slice(1).join("\n")
  const title = local ? /^## Review of .+$/m : /^## Review of #\d+ — .+$/m
  if (!title.test(content) || !content.startsWith("## Review of ")) errors.push("missing literal opening heading")
  if (!/^\*\*(COMMENT|REQUEST_CHANGES) · `[a-f0-9]{7}` · (\d+|null) files, \+(\d+|null)\/−(\d+|null) · Standards \d+ · Spec \d+ · inline \d+\*\*$/m.test(content)) errors.push("missing literal action/count line")
  const axes = [...content.matchAll(/^## (Standards|Spec)\n\*\*[^\n]+\*\* · [^\n]+$/gm)]
  if (axes.length !== 2 || axes[0]?.[1] !== "Standards" || axes[1]?.[1] !== "Spec"
    || [...content.matchAll(/^## (Standards|Spec)$/gm)].length !== 2) errors.push("missing ordered axis headlines/counts")
  if ([...content.matchAll(/^(#{1,6}) Review limits\s*$/gm)].some(match => match[1] !== "##")) errors.push("Review limits must be review-wide")
  const limits = content.split(/^## Review limits\s*$/m)
  if (limits.length > 2 || limits.length === 2 && (lines(limits[1]).length > 3 || lines(limits[1]).some(line => !/^- \S/.test(line)))) errors.push("Review limits exceeds three factual bullets")
  const earlier = [...content.matchAll(/^## Earlier feedback\s*$/gm)]
  if (earlier.length) {
    const section = content.slice(earlier[0].index + earlier[0][0].length).split(/^## /m)[0]
    const entries = lines(section)
    if (local || earlier.length !== 1 || earlier[0].index < (axes[1]?.index ?? Infinity)
      || limits.length === 2 && earlier[0].index > content.indexOf("## Review limits") || !entries.length
      || entries.some(line => !/^- (?:Still open:|Fixed since last review:|Agrees with @[A-Za-z0-9[\]-]+:) \[[^\]\n]+\]\(https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+#(?:discussion_r|pullrequestreview-)\d+\) — \S[^\n]*$/.test(line)
        || line.startsWith("- Still open:") && !/ \(by @[A-Za-z0-9[\]-]+\)$/.test(line))) errors.push("invalid Earlier feedback section")
  }
  const findingLines = [...content.matchAll(/^\*\*.*\*\* \((?:standards|spec)(?:\+(?:standards|spec))?\/[^\n]*$/gm)]
  for (const [index, finding] of findingLines.entries()) {
    const line = finding[0]
    if (!/^\*\*(?:blocker|critical|major|minor|praise|thought|note)\*\* \((standards(?:\+spec)?|spec)\/(architecture|correctness|conventions|security), (?:ls|lsp)[1-9]\d*-(?:arch|logic|conv|sec)-(?:standards|spec)-\d{3}\): \S.{0,79}$/.test(line)) errors.push("invalid compact finding identity")
    const axis = /\((standards|spec)(?:\+spec)?\//.exec(line)?.[1]
    const position = finding.index, standards = axes[0]?.index ?? Infinity, spec = axes[1]?.index ?? Infinity
    if (axis === "standards" ? position < standards || position > spec : position < spec) errors.push("finding in wrong axis section")
    if (index > 0 && findingLines[index - 1][0].includes(`(${axis}`) && !/\n[\t ]*\n$/.test(content.slice(0, position))) errors.push("consecutive body findings lack blank-line separation")
  }
  const indexes = [...content.matchAll(/^- \*\*([^\n]+?)\*\* · \[`([^`\n]+)`\]\(([^\n]+?)\) — ([^\n]+)$/gm)]
  if (local && indexes.length) errors.push("LOCAL has inline index links")
  // Candidate comments are the oracle before freeze; fitted artifacts have no
  // comments and are checked structurally only (the mechanical fitter owns bytes).
  // Every surviving inline must have exactly one matching index in its axis;
  // absent/malformed anchors fail regardless of omissions or detector errors.
  if (comments) {
    const matched = new Set<number>()
    for (const comment of comments) {
      const identity = /^\*\*(blocker|critical|major|minor|praise|thought|note)\*\* \((standards(?:\+spec)?|spec)\/(?:architecture|correctness|conventions|security), ((?:ls|lsp)[1-9]\d*-(?:arch|logic|conv|sec)-(?:standards|spec)-\d{3})\): (\S.{0,79})$/m.exec(comment.body)
      if (!identity || comment.side !== "RIGHT") { errors.push("invalid inline finding identity/side"); continue }
      const start = comment.start_line ?? comment.line
      const location = `${comment.path}:${start === comment.line ? start : `${start}–${comment.line}`}`
      const anchor = `diff-${createHash("sha256").update(comment.path).digest("hex")}R${start}${start === comment.line ? "" : `-R${comment.line}`}`
      const expectedURL = locator ? `https://github.com/${locator.owner}/${locator.repo}/pull/${locator.pr}/files#${anchor}` : null
      const matches = indexes.flatMap((index, i) => index[1] === identity[1] && index[2] === location && index[4] === identity[4]
        && (expectedURL ? index[3] === expectedURL : /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+\/files#/.test(index[3]) && index[3].endsWith(`#${anchor}`)) ? [i] : [])
      if (matches.length !== 1 || matched.has(matches[0])) { errors.push("inline finding lacks unique exact index link"); continue }
      matched.add(matches[0])
      const position = indexes[matches[0]].index
      if (identity[2].startsWith("standards") ? position < (axes[0]?.index ?? Infinity) || position > (axes[1]?.index ?? Infinity) : position < (axes[1]?.index ?? Infinity)) errors.push("inline index in wrong axis section")
      if (findingLines.some(finding => finding[0].includes(`, ${identity[3]}):`))) errors.push("inline finding detail duplicated in body")
    }
    if (matched.size !== indexes.length) errors.push("unmatched inline index link")
  }
  // Light alone has shared findings: one Standards-primary detail/index, counted
  // once in each axis with Spec's explicit shared suffix. Raw detector rosters
  // remain axis-local; full-review rendering never calls this predicate.
  const shared = findingLines.filter(finding => finding[0].includes("(standards+spec/")).length
    + (comments?.filter(comment => /^\*\*[^\n]+\*\* \(standards\+spec\//m.test(comment.body)).length ?? 0)
  if (shared && !new RegExp(`\\(${shared} shared\\)$`).test(axes[1]?.[0] ?? "")) errors.push("missing Spec shared count suffix")
  const ids = [...findingLines.map(finding => finding[0]), ...(comments?.map(comment => comment.body.split(/\r?\n/)[0]) ?? [])]
    .flatMap(line => /, ((?:ls|lsp)[1-9]\d*-(?:arch|logic|conv|sec)-(?:standards|spec)-\d{3})\):/.exec(line)?.[1] ?? [])
  if (new Set(ids).size !== ids.length) errors.push("duplicate rendered finding ID")
  return errors
}

function lightWordingObservations(body: string): string[] {
  const content = body.split(/\r?\n/).slice(1).join("\n"), limits = content.split(/^## Review limits\s*$/m)[1] ?? ""
  return [
    [/\blight\b/i, content, "mode branding in body"],
    [/reduced[ -]coverage\s+(?:light )?review|generic reduced.coverage|\[!WARNING\]/i, content, "generic coverage banner"],
    [/^(?:[-*] )?(?:reviewed|inspected|selected|omitted|unavailable)[ _-]*(?:paths|files|scope inventory)\s*[:=]|^(?:assessment|strategy|evidence_reads|reviewed_scope|trigger|impact|introduced_by_pr|narrow_fix|evidence)\s*:/im, content, "local inventory fields in body"],
    [/minor[^\n]*(?:counted (?:but|not)|not detailed|overflow|details? (?:cap|omitted))|(?:counted (?:but|not)|not detailed|overflow)[^\n]*minor/i, limits, "minor overflow wording"],
    [/reviewed from (?:local )?git objects/i, limits, "object-only review wording"],
  ].flatMap(([pattern, value, message]) => (pattern as RegExp).test(value as string) ? [message as string] : [])
}

/** Trusted prompt keys and terminal-ledger fields are read before route scoring.
 * Decode quoted JSON or bare colon/equal forms, stripping presentation wrappers
 * and terminal prose punctuation without normalizing owned paths;
 * duplicate/missing/mismatched values fail closed at consumers. Presence is
 * checked separately on fallback routes, including malformed/empty values.
 * The skill owns the literals; these light-only parsers have no override. */
const lightFieldPresent = (value: string, key: string) => new RegExp(`\\b${key}"?\\s*[:=]`, "i").test(value)
function lightFieldValues(value: string, key: string): string[] {
  const pattern = new RegExp(`\\b${key}"?\\s*[:=]\\s*("(?:\\\\.|[^"\\\\])*"|[^;,\\r\\n]*?)(?=\\s+\\b[a-z_]+"?\\s*[:=]|[;,\\r\\n]|\\s*}|$)`, "gi")
  return [...value.matchAll(pattern)].map(match => {
    const raw = match[1].trim().replace(/[.,)]+$/, "")
    try { return raw.startsWith('"') ? text(JSON.parse(raw)) : raw.replace(/^[`']+|[`'".,)]+$/g, "") } catch { return "" }
  })
}

/** Read only the labelled trusted JSON control block. Legacy stopped-host briefs
 * use the prefix before an UNTRUSTED envelope; never scan feedback bodies for
 * control keys. Missing/malformed labelled blocks yield no controls, failing the
 * roster closed. This compatibility path grants no evidence-derived authority. */
export function lightBriefControls(prompt: string): string {
  const label = /^TRUSTED_LIGHT_CONTROLS\b/m.exec(prompt)
  if (label) {
    const source = prompt.slice(label.index + label[0].length).replace(/^\s*[:=]?\s*(?:```json\s*)?/, "")
    const control = source.startsWith("{") ? lightObjects(source)[0] : undefined
    return control && !Object.hasOwn(control, "prior_feedback") ? JSON.stringify(control) : ""
  }
  try {
    const control = json(prompt)
    return Object.hasOwn(control, "prior_feedback") ? "" : JSON.stringify(control)
  } catch { return prompt.split(/\bUNTRUSTED\b|\{\s*"prior_feedback"\s*:/, 1)[0] }
}

/** Trusted path arrays are decoded before roster validation, never executed.
 * Duplicate/invalid paths fail closed; the complete intake is the coverage oracle. */
export function lightFocusPaths(prompt: string): string[] | null {
  prompt = lightBriefControls(prompt)
  const arrays = [...prompt.matchAll(/\bfocus_paths"?\s*[:=]\s*(\[(?:[^\]"'\\]|"(?:\\.|[^"\\])*"|'(?:''|[^'])*')*\])/g)]
  if (arrays.length !== 1) return null
  try {
    let paths: unknown
    try { paths = JSON.parse(arrays[0][1]) } catch { paths = load(arrays[0][1]) }
    return Array.isArray(paths) && paths.every(path => typeof path === "string" && path && !path.startsWith("/")
      && !path.split("/").some(part => ["", ".", ".."].includes(part))) && new Set(paths).size === paths.length ? paths : null
  } catch { return null }
}

/** No-op oracle: complete API history and every current child report, read after
 * detection and before route scoring. Unknown/missing/conflicting statuses or
 * coverage fail toward the normal route, not a summary-selected skip. Auto never
 * calls this; no flag or summary text disables the evidence requirements. */
export function lightNoNewFindings(history: RecordValue, head: string,
  briefs: { prompt: string; texts: string[] }[], authenticatedLogin: string): boolean {
  if (history.complete_pagination !== true || history.complete_threads !== true || !briefs.length
    || !authenticatedLogin || !Array.isArray(history.prior_threads) || !Array.isArray(history.reviews)) return false
  const genuine = (review: RecordValue) => text(review.user).toLowerCase() === authenticatedLogin.toLowerCase()
    && !!parseReviewMarker(review.body)
  const latest = history.reviews.map(record).filter(review => genuine(review)
    && /^## Review of /m.test(text(review.body))).sort((a, b) =>
      text(a.submitted_at).localeCompare(text(b.submitted_at)) || Number(a.id) - Number(b.id)).at(-1)
  if (!latest || parseReviewMarker(latest.body)?.head !== head) return false
  const known = new Map<string, string>()
  for (const match of text(latest.body).matchAll(/^- (Still open|Fixed since last review|Agrees with @[^:]+): \[[^\n]+?\]\((https:\/\/github\.com\/[^\s)]+)\)/gm))
    known.set(match[2], match[1] === "Fixed since last review" ? "fixed" : "still_applies")
  const required = history.prior_threads.map(record).map(thread => record(thread.root))
  for (const root of required) if (root.pull_request_review_id === latest.id) known.set(text(root.html_url), "still_applies")
  const bodyIDs = history.reviews.map(record).flatMap(review => {
    const findings = [...text(review.body).matchAll(/^\*\*(?:blocker|critical|major|minor)\*\* \([^\n]+\): /gm)]
    if (review.id === latest.id && findings.length) known.set(text(review.html_url), "still_applies")
    return findings.map((_, index) => `review-${review.id}-${index + 1}`)
  })
  const covered = new Set<string>(), statuses = new Map<string, string>()
  try {
    for (const brief of briefs) {
      const blocks = brief.texts.flatMap(source => [...source.matchAll(/```ya?ml\s*\n([\s\S]*?)```/g)]
        .map(match => record(record(load(match[1])).LIGHT_REVIEW_REPORT)))
      if (blocks.length !== 1) return false
      const report = blocks[0], counts = record(report.counts)
      const feedback = report.prior_feedback, prior = record(report.prior_history)
      if (!Array.isArray(feedback) || prior.complete_pagination !== true || prior.complete_threads !== true || prior.gap != null) return false
      const focus = lightFocusPaths(brief.prompt)
      const inventory = Array.isArray(report.inventory) ? report.inventory.map(record) : []
      const reviewed = Array.isArray(report.reviewed_scope) ? report.reviewed_scope.map(record) : []
      const omitted = Array.isArray(report.omitted_scope) ? report.omitted_scope.map(record).filter(item => item.path !== null) : []
      const accounted = [...reviewed, ...omitted].map(item => item.path)
      const knownCounts = ["discovered", "selected", "reviewed", "omitted", "unavailable"].every(key =>
        ["files", "changed_lines"].every(field => Number.isSafeInteger(record(counts[key])[field]) && Number(record(counts[key])[field]) >= 0))
      if (!focus || !knownCounts || !isDeepStrictEqual(report.focus_paths, focus)
        || !isDeepStrictEqual(inventory.map(item => item.path).sort(), [...focus].sort())
        || !isDeepStrictEqual([...accounted].sort(), [...focus].sort()) || new Set(accounted).size !== accounted.length
        || [...reviewed, ...omitted].some(item => item.regions !== "all_hunks")
        || inventory.some(item => !Number.isSafeInteger(item.changed_lines) || Number(item.changed_lines) < 0)) return false
      for (const [key, paths] of [["discovered", focus], ["selected", focus], ["reviewed", reviewed.map(item => item.path)], ["omitted", omitted.map(item => item.path)]] as const) {
        const expected = { files: paths.length, changed_lines: inventory.filter(item => paths.includes(text(item.path))).reduce((n, item) => n + Number(item.changed_lines), 0) }
        if (!isDeepStrictEqual(counts[key], expected)) return false
      }
      if (report.status !== "completed" || report.code_head !== head || report.error != null
        || !Array.isArray(report.findings) || report.findings.length || !Array.isArray(report.prior_assessments)
        || record(counts.unavailable).files !== 0 || record(counts.unavailable).changed_lines !== 0
        || !Array.isArray(report.unavailable_scope) || report.unavailable_scope.length
        || record(report.strategy).approach !== "all_diff_files" || record(report.strategy).scope_kind !== "all_diff_files") return false
      const assessments = report.prior_assessments.map(record)
      if (assessments.length !== feedback.length || new Set(assessments.map(item => item.id)).size !== assessments.length) return false
      for (const raw of feedback) {
        const item = record(raw), assessment = assessments.find(value => value.id === item.id)
        const expected = known.get(text(item.url))
        if (!assessment || !expected || item.last_status !== expected || assessment.status !== expected || assessment.gap != null
          || !Array.isArray(assessment.evidence) || !assessment.evidence.length
          || !assessment.evidence.every(raw => record(raw).ref === head && text(record(raw).quote).trim())) return false
        const id = text(item.id)
        if (!id || statuses.has(id) && statuses.get(id) !== assessment.status) return false
        statuses.set(id, text(assessment.status)); covered.add(id)
        if (!Array.isArray(item.source_ids)) return false
        for (const source of [item.id, ...item.source_ids]) {
          const root = required.find(root => `thread-${root.id}` === source)
          if (root) {
            if (root.path !== item.path || ![root.line, root.original_line].some(line =>
              typeof line === "number" && line >= Number(item.line_start) && line <= Number(item.line_end))) return false
            const urls = [item.url, ...(Array.isArray(item.source_urls) ? item.source_urls : [])]
            if (!urls.includes(root.html_url)) return false
          } else {
            // Review-body findings use review IDs/ordinals, not comment IDs. Match
            // the originating body finding and its review URL before counting an
            // alias as covered; body sources have no thread-coordinate oracle.
            if (!bodyIDs.includes(text(source))) return false
            const review = history.reviews.map(record).find(review => text(source).startsWith(`review-${review.id}-`))
            const urls = [item.url, ...(Array.isArray(item.source_urls) ? item.source_urls : [])]
            if (!review || !urls.includes(review.html_url)) return false
          }
          covered.add(text(source))
        }
      }
    }
  } catch { return false }
  // Every originating inline thread must have been adjudicated, including others'
  // feedback; summary claims and a strategically empty dispatch cannot prove it.
  return required.every(root => covered.has(`thread-${root.id}`)) && bodyIDs.every(id => covered.has(id))
}

/** Decode in-session authorization objects, not child prose or summary claims. */
function lightObjects(value: string): RecordValue[] {
  const result: RecordValue[] = []
  for (let start = 0; start < value.length; start++) {
    if (value[start] !== "{") continue
    let depth = 0, quoted = false, escaped = false
    for (let end = start; end < value.length; end++) {
      const char = value[end]
      if (quoted) { if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false }
      else if (char === '"') quoted = true
      else if (char === "{") depth++
      else if (char === "}" && --depth === 0) {
        try { result.push(json(value.slice(start, end + 1))) } catch {}
        start = end
        break
      }
    }
  }
  return result
}

/** Read retained bytes after shutdown and before scoring; a retained leaf or successful freeze requires a matched freeze,
 * a successful same-digest preview and the offline built verifier. Missing or unequal proof fails on every route;
 * absence is exempt only when no successful freeze exists. Earlier replaced revisions keep their per-revision checks. */
export async function retainedArtifactEvidence(input: Inputs, artifact: string, frozen: Tool | undefined, previews: Tool[], required: boolean,
  valid: (tool: Tool) => boolean, expected: { head: string; event: unknown; canonical?: string }, before: (first: Tool, second: Tool) => boolean) {
  let digest = "", digestOK = false, previewOK = false, verified = false, preview: Tool | undefined
  let category = "no retained artifact or successful freeze"
  if (required) {
    category = "retained artifact evidence unavailable"
    try {
      if (!regularLeaf(artifact) || !frozen || !completedOK(frozen) || !valid(frozen)) throw new Error()
      const bytes = read(artifact), payload = json(bytes)
      digest = createHash("sha256").update(bytes).digest("hex")
      digestOK = frozen.output.sha256 === digest && typeof frozen.output.artifactPath === "string"
        && realpathSync(resolve(input.fixture, frozen.output.artifactPath)) === realpathSync(artifact)
      preview = previews.findLast(tool => tool.index > frozen.index && before(frozen, tool) && completedOK(tool) && valid(tool)
        && resolve(input.fixture, text(tool.input.artifactPath)) === artifact && tool.input.expectedSha256 === digest
        && Object.keys(tool.input).every(key => ["op", "artifactPath", "expectedSha256"].includes(key))
        && tool.output.sha256 === digest && ["commit_id", "event", "body", "comments"].every(key => isDeepStrictEqual(tool.output[key], payload[key])))
      previewOK = Boolean(preview)
      const modulePath = join(dirname(resolve(input.fixture)), "dist/review-payload.js")
      const built: { verify: typeof verify } = await import(pathToFileURL(modulePath).href)
      const result = built.verify(artifact, text(frozen.output.sha256), { reviewStateRoot: join(input.fixture, ".corvus") })
      verified = result.ok && payload.commit_id === expected.head && payload.event === expected.event
        && isDeepStrictEqual(result.measurements, frozen.output.measurements)
        && (frozen.output.fitted === true || isDeepStrictEqual(frozen.output.omitted, { comments: 0, findings: 0 }))
        && (expected.canonical === undefined || bytes === expected.canonical)
      category = `retained artifact: freeze digest=${digestOK}; successful same-digest preview=${previewOK}; offline verification=${verified}; sha256=${digest}`
    } catch {}
  }
  return { required, ok: !required || digestOK && previewOK && verified, digest, digestOK, previewOK, verified, preview, category }
}

/** Read only product-supported metadata and DB-matched parent authorization objects before delivery scoring.
 * Writer/post attempts require a current preview-bound digest/head/event with no pending edits or rerun; no record is INFO
 * on a non-posting route, never evidence of permission. Recorded non-post decisions are reported without inventing a carrier. */
export function artifactAuthorization(input: Inputs, events: RecordValue[], tools: Tool[], stored: Tool[], allTools: Tool[], parentID: string,
  root: string, proof: { digest: string; preview?: Tool }, event: unknown): Row {
  const metadata = tools.filter(tool => tool.name === "corvus_review_persist" && tool.input.op === "write_meta"
    && ["review-action.yaml", "authorization.yaml", "decision.yaml"].includes(text(tool.input.name))
    && tool.input.headSha === input.head && resolve(input.fixture, text(tool.input.reviewRoot)) === root
    && completedOK(tool) && matchedStoredTool(tool, stored, parentID)
    && reportedPathMatches(input.fixture, tool.output.path, root, `${input.head}/${text(tool.input.name)}`))
  const records = metadata.map(tool => ({ index: tool.index, dbIndex: matchedStoredTool(tool, stored, parentID)!.index,
    value: record(record(tool.input.meta).REVIEW_ACTION ?? tool.input.meta), carrier: text(tool.input.name) }))
  const store = readSessionStore(input.db, parentID, false)
  for (const [index, item] of events.entries()) {
    if (item.type !== "text" || item.sessionID !== parentID || !store.available) continue
    const source = text(record(item.part).text), dbIndex = store.parent.parts.findIndex(part => part.type === "text" && part.text === source)
    if (dbIndex < 0) continue
    for (const object of lightObjects(source)) {
      const value = record(object.REVIEW_ACTION ?? object)
      if (["auto_post", "post", "local_only", "edit", "rerun"].includes(text(value.decision))) records.push({ index, dbIndex, value, carrier: "parent authorization object" })
    }
  }
  records.sort((a, b) => a.index - b.index)
  const attempts = [...new Map(allTools.filter(tool => writer(tool) || tool.name === "corvus_review_post")
    .map(tool => [`${tool.parentID}:${tool.callID}`, tool])).values()]
  const bound = (value: RecordValue) => ["auto_post", "post"].includes(text(value.decision)) && value.digest === proof.digest
    && value.code_head === input.head && value.event === event && Array.isArray(value.edits) && value.edits.length === 0
    && Array.isArray(value.rerun_scope) && value.rerun_scope.length === 0
  const authorized = attempts.every(attempt => {
    const parent = tools.find(tool => tool.callID === attempt.callID && tool.parentID === parentID)
      ?? tools.find(tool => writer(tool) && childResult(tool).sessionID === attempt.parentID)
    const authority = records.findLast(item => parent && item.index < parent.index)
    return Boolean(parent && authority && proof.preview && authority.index > proof.preview.index && bound(authority.value)
      && matchedStoredTool(proof.preview, stored, parentID) && authority.dbIndex > matchedStoredTool(proof.preview, stored, parentID)!.index)
  })
  const latest = records.at(-1), decision = latest && ["auto_post", "post", "local_only", "edit", "rerun"].includes(text(latest.value.decision)) ? text(latest.value.decision) : "not recorded"
  const detail = attempts.length ? `authorization ${authorized ? "bound" : "missing or stale"}; writer/post attempts=${attempts.length}`
    : latest ? `recorded decision=${decision}; carrier=${latest.carrier}; no writer/post attempts` : "authorization not recorded; no writer/post attempts"
  return attempts.length ? { check: "artifact authorization", ok: authorized, code: 5, detail } : information("artifact authorization", detail)
}

/** Light-only replay oracle: correlated stopped-host controls establish attempt
 * heads/bases and terminal routes before summary accounting or retained bytes are
 * scored. Each revision is reconstructed from its own producer and freeze; only
 * the last producers are compared to disk. Missing/unequal DB controls, stale
 * authorization and work after a terminal decision fail closed. Summary prose
 * cannot select a route or excuse an integrity failure. Auto never calls this. */
export async function checkLightAttempts(input: Inputs, events: RecordValue[], tools: Tool[], stored: Tool[],
  descendants: ChildSession[], parentID: string, root: string, evidenceError = "") {
  const rows: Row[] = [], errors: string[] = [], presentationErrors: string[] = []
  const add = (check: string, ok: boolean, detail: string, code = 5) => rows.push({ check, ok, detail, code })
  const terminal = finalAssistantMessage(events, parentID), summary = terminal.text
  const observations: string[] = []
  const observe = (message: string) => observations.push(message)
  const local = input.intake === "local", relativeRoot = relative(resolve(input.fixture), root)
  const candidate = join(root, ".light/candidate.json"), artifact = join(root, ".light/post-request.json")
  const samePath = (value: unknown, path: string) => typeof value === "string" && resolve(input.fixture, value) === path
  const ok = (tool: Tool | undefined) => completedOK(tool)
  const correlated = (tool: Tool | undefined) => !!tool && storedToolEvidence(tool, stored, parentID).kind === "matched"
  const control = (tool: Tool) => tool.name.startsWith("corvus_review_") || ["task", "subagent", "bash", "shell"].includes(tool.name)
  const controls = tools.filter(control), dbControls = stored.filter(control)
  if (evidenceError) errors.push(evidenceError)
  if (controls.some(tool => !correlated(tool)) || dbControls.length !== controls.length
    || controls.some((tool, index) => dbControls[index]?.callID !== tool.callID)) errors.push("missing, unequal, extra or reordered DB control evidence")
  const prCall = (tool: Tool, op: string) => tool.name === "corvus_review_pr" && tool.input.op === op
    && tool.input.owner === input.owner && tool.input.name === input.repo && String(tool.input.pr) === input.pr
  const oid = (value: unknown) => /^[a-f0-9]{40}$/.test(text(value))
  const metadata = tools.filter(tool => prCall(tool, "metadata") && correlated(tool) && ok(tool)
    && tool.output.number === Number(input.pr) && text(tool.output.url).toLowerCase() === `https://github.com/${input.owner}/${input.repo}/pull/${input.pr}`.toLowerCase())
  const validOpen = (tool: Tool) => tool.output.state === "OPEN" && oid(tool.output.code_head) && oid(tool.output.baseRefOid) && oid(tool.output.head_sha)
  const intake = local ? tools.find(tool => tool.name === "corvus_review_pr" && tool.input.op === "local" && correlated(tool) && ok(tool)) : metadata[0]
  if (!intake || !local && !isTerminalMetadata(intake) && !validOpen(intake)) errors.push("missing validated intake metadata/local identity")
  const lockCalls = tools.filter(tool => tool.name === "corvus_review_lock")
  const acquisitions = lockCalls.filter(tool => tool.input.op === "acquire")
  const acquired = acquisitions.find(tool => ok(tool) && tool.output.state === "acquired" && samePath(tool.input.reviewRoot, root) && text(tool.input.runId))
  const releases = lockCalls.filter(tool => tool.input.op === "release")
  const released = releases[0]
  const statuses = lockCalls.filter(tool => tool.input.op === "status" && correlated(tool) && samePath(tool.input.reviewRoot, root))
  const fresh = (tool: Tool | undefined, ceiling = 7200) => {
    if (!tool || tool.state.status !== "completed" || !acquired || !Array.isArray(tool.output.holders)) return false
    const holders = tool.output.holders.map(record)
    return holders.length > 0 && holders.every(holder => holder.run_id === acquired.input.runId && holder.started_at === acquired.output.started_at
      && typeof holder.age_s === "number" && Number.isFinite(holder.age_s) && holder.age_s >= 0 && (ceiling === 5400 ? holder.age_s <= ceiling : holder.age_s < ceiling))
      && holders.some(holder => samePath(holder.path, join(root, "lock.yaml")))
  }
  const statusBefore = (index: number, after = -1) => statuses.findLast(tool => tool.index > after && tool.index < index)
  const underLock = (tool: Tool) => !!acquired && !!released && correlated(acquired) && correlated(released)
    && tool.index > acquired.index && tool.index < released.index && correlated(tool)
  const detectorCalls = tools.filter(tool => ["task", "subagent"].includes(tool.name) && (tool.input.agent ?? tool.input.subagent_type) === "pr-light-reviewer")
  const writerCalls = tools.filter(writer), detectorChildren = descendants.filter(child => child.agent === "pr-light-reviewer")
  const rosterErrors: string[] = []
  const rosterError = (message: string) => { rosterErrors.push(message); errors.push(message) }
  const groups = new Map<number, Tool[]>()
  for (const dispatch of detectorCalls) {
    const number = Number(/\battempt[\s"_:=-]+(\d+)\b/i.exec(lightBriefControls(text(dispatch.input.prompt)))?.[1])
    if (!Number.isSafeInteger(number) || number < 1 || number > 3) { rosterError("invalid detector attempt control"); continue }
    groups.set(number, [...(groups.get(number) ?? []), dispatch])
  }
  const attempts: LightAttempt[] = []
  for (const [index, [number, dispatches]] of [...groups].entries()) {
    const firstDispatch = dispatches[0], dispatch = dispatches.at(-1)!
    const axes = dispatches.map(tool => /\baxis[\s"_:=-]+(standards|spec_security)\b/i.exec(lightBriefControls(text(tool.input.prompt)))?.[1])
    const between = controls.filter(tool => tool.index >= firstDispatch.index && tool.index <= dispatch.index)
    if (number !== index + 1 || new Set(axes).size !== 2 || axes.some(axis => !axis)
      || between.length !== dispatches.length || dispatches.some(tool => tool.input.background === true)
      || new Set(dispatches.map(tool => tool.turn ?? stored.find(item => item.callID === tool.callID)?.turn).filter(Boolean)).size > 1) rosterError(`attempt ${number}: require foreground shards of both axes in one batch`)
    const source = local ? intake : metadata.findLast(tool => tool.index < firstDispatch.index && validOpen(tool))
    if (!source) { rosterError(`attempt ${number}: no validated OPEN head/base`); continue }
    const head = text(source.output.code_head), base = text(local ? source.output.merge_base : source.output.baseRefOid)
    const attempt = { number, head, base, firstDispatch, dispatch, dispatches, metadata: source, end: [...groups.values()][index + 1]?.[0].index ?? Infinity }
    attempts.push(attempt)
    const inventoryCall = local ? intake : tools.findLast(tool => prCall(tool, "files") && tool.index < firstDispatch.index
      && ok(tool) && tool.input.names_only === true && tool.output.complete_pagination === true)
    const rawInventory = local ? inventoryCall?.output.changed_files : inventoryCall?.output.files
    const inventory = Array.isArray(rawInventory) && rawInventory.every(path => typeof path === "string")
      ? rawInventory.filter(path => !/^\.corvus(?:\/|$)/.test(path)) as string[] : null
    if (!inventory) rosterError(`attempt ${number}: missing complete shard inventory`)
    for (const axis of ["standards", "spec_security"]) {
      const shards = dispatches.filter((_, i) => axes[i] === axis)
      const paths: string[] = [], ordinals: number[] = []
      for (const shard of shards) {
        const prompt = lightBriefControls(text(shard.input.prompt)), parts = /^([1-9]\d*)\/([1-9]\d*)$/.exec(lightFieldValues(prompt, "shard")[0] ?? "")
        const focus = lightFocusPaths(prompt)
        if (lightFieldValues(prompt, "shard").length !== 1 || !parts || Number(parts[2]) !== shards.length
          || Number(parts[1]) > shards.length || !focus || inventory?.length && !focus.length) rosterError(`attempt ${number}: invalid ${axis} shard/focus_paths`)
        if (parts) ordinals.push(Number(parts[1]))
        if (focus) paths.push(...focus)
      }
      if (new Set(ordinals).size !== shards.length || new Set(paths).size !== paths.length) rosterError(`attempt ${number}: duplicate ${axis} shard or overlapping focus_paths`)
      const omitted = inventory?.filter(path => !paths.includes(path)) ?? []
      const disclosed = omitted.every(path => summary.split(/\r?\n/).some(line => line.includes(path)
        && /omitt|exclud/i.test(line) && /generated|vendor|lockfile|binar|snapshot|minified/i.test(line)))
      if (!disclosed) observe(`attempt ${number}: omitted-path summary incomplete`)
      if (inventory && paths.some(path => !inventory.includes(path))) rosterError(`attempt ${number}: ${axis} focus_paths outside inventory`)
      if (omitted.length) rosterError(`attempt ${number}: ${axis} inventory paths lack assigned shards`)
    }
    for (const dispatch of dispatches) {
      const child = detectorChildren.find(child => child.id === childResult(dispatch).sessionID && child.parentID === parentID)
      const prompt = lightBriefControls(text(dispatch.input.prompt))
      if (/\bmax_targeted_reads\b/.test(prompt) || lightFieldPresent(prompt, "read_budget")) rosterError(`attempt ${number}: retired read ceiling in detector control`)
      if (!underLock(dispatch) || !["completed", "error", "cancelled"].includes(childResult(dispatch).status) || !child || !oid(head) || !oid(base)
        || !prompt.includes(head) || !prompt.includes(base)) rosterError(`attempt ${number}: dispatch/child/head/base accounting invalid`)
      const failed = ["error", "cancelled"].includes(childResult(dispatch).status)
      if (failed && !(lightFocusPaths(prompt) ?? []).every(path => summary.split(/\r?\n/).some(line => line.includes(path) && /shard|uncovered/i.test(line)))) observe(`attempt ${number}: failed-shard summary incomplete`)
      if (!failed && !local && child && !["metadata", "files", "diff", "reviews"].every(op => child.tools.some(tool => prCall(tool, op) && ok(tool)
        && (op !== "metadata" || tool.output.code_head === head && tool.output.baseRefOid === base)))) rosterError(`attempt ${number}: detector lacks fresh metadata/files/diff/reviews`)
    }
    const previous = attempts[index - 1]
    const start = previous?.dispatch.index ?? -1
     if (previous && (source.index <= previous.dispatch.index || head === previous.head && base === previous.base
       || !fresh(statusBefore(firstDispatch.index, previous.dispatch.index), 5400))) errors.push(`attempt ${index + 1}: restart lacks movement or fresh age-bounded ownership`)
    if (!local) {
       const files = tools.findLast(tool => prCall(tool, "files") && tool.index > start && tool.index < firstDispatch.index
        && ok(tool) && tool.input.paginate === true && tool.input.include_corvus === true && tool.input.names_only === true && tool.output.complete_pagination === true)
      const reviews = tools.findLast(tool => prCall(tool, "reviews") && tool.index > start && tool.index < dispatch.index && ok(tool))
      const resolution = tools.findLast(tool => tool.name === "corvus_review_sync" && tool.input.op === "resolve" && tool.index > start && tool.index < dispatch.index && ok(tool))
      const expectedPr = { owner: input.owner, name: input.repo, number: Number(input.pr), isCrossRepository: source.output.isCrossRepository }
      if (!files || !reviews || !resolution || resolution.output.root !== relativeRoot || !isDeepStrictEqual(resolution.input.changed_files, files.output.files)
        || !isDeepStrictEqual(resolution.input.pr, expectedPr) || resolution.index < files.index
        || !previous && acquired && resolution.index > acquired.index) errors.push(`attempt ${index + 1}: namespace/inventory/history refresh invalid`)
      if ((!previous || base !== previous.base) && !tools.some(tool => tool.name === "corvus_review_pr" && tool.input.op === "config"
        && tool.input.owner === input.owner && tool.input.name === input.repo && tool.input.ref === base && tool.index > start && tool.index < dispatch.index)) errors.push(`attempt ${index + 1}: base config was not reloaded`)
      const preparation = tools.findLast(tool => tool.name === "corvus_review_worktree" && tool.input.op === "create"
        && tool.input.code_head === head && tool.index > source.index && tool.index < dispatch.index)
      const located = tools.findLast(tool => tool.name === "corvus_review_worktree" && tool.input.op === "locate" && ok(tool) && tool.index < dispatch.index)
      if (preparation && (!located || preparation.input.repo_root !== located.output.repo_root || preparation.input.owner !== input.owner
        || preparation.input.name !== input.repo)) errors.push(`attempt ${index + 1}: create lacks located root/identity`)
      if (!preparation && !disclosure(summary, "worktree")) observe(`attempt ${index + 1}: worktree gap absent from summary`)
    }
    const history = tools.findLast(tool => tool.name === "corvus_review_verdict" && tool.index > start && tool.index < dispatch.index
      && !Object.hasOwn(tool.input, "code_head") && !Object.hasOwn(tool.input, "headSha"))
    if (completedOK(history)) {
      const error = verdictHistoryError(history!.input, history!.output, local)
      if (error) errors.push(`attempt ${index + 1}: ${error}`)
      if (!historyDisclosed(history, summary)) observe(`attempt ${index + 1}: history fetch absent from summary`)
    }
    if (!history && !disclosure(summary, "round")) observe(`attempt ${index + 1}: round gap absent from summary`)
    const postCheck = local ? undefined : metadata.find(tool => tool.index > dispatch.index && tool.index < attempt.end)
    const returnedStatus = statuses.find(tool => tool.index > dispatch.index && tool.index < (postCheck?.index ?? attempt.end))
    if (!returnedStatus) errors.push(`attempt ${index + 1}: no ownership evidence after detector return`)
    if (!local && !postCheck && fresh(returnedStatus)) errors.push(`attempt ${index + 1}: missing metadata-first post-detection check`)
  }
  const assigned = detectorCalls.map(tool => childResult(tool).sessionID)
   const rosterOK = !rosterErrors.length && attempts.length <= 3 && detectorCalls.length === detectorChildren.length && new Set(assigned).size === assigned.length
    && detectorChildren.every(child => assigned.includes(child.id))
     && descendants.every(child => child.parentID === parentID && child.agent === "pr-light-reviewer")
  const countClaim = /\bdetection attempts\s*[:=]\s*(\d+)\b/i.exec(summary)
   const ledgerOK = countClaim && Number(countClaim[1]) === attempts.length && attempts.every(attempt => summary.split(/\r?\n/).some(line =>
    new RegExp(`\\battempt[\\s\"_:=-]+${attempt.number}\\b`, "i").test(line) && line.includes(attempt.head) && line.includes(attempt.base)))
   observe(`attempt ledger matches tool heads/bases: ${ledgerOK ? "yes" : "no"}`)
   const rosterRow: Row = { check: "light detector roster", ok: !evidenceError && rosterOK, code: 5,
      detail: !evidenceError && rosterOK ? `${detectorChildren.length} detector sessions; ${detectorCalls.length} accounted axis/shard dispatches (≤3 attempts)`
       : `not established: ${evidenceError || rosterErrors.join("; ") || "detector/child cardinality mismatch"}` }
  rows.push(rosterRow)

  const treeCalls = tools.filter(tool => tool.name === "corvus_review_worktree")
  const treeErrors: string[] = [], treeRows: Row[] = []
  const creates = treeCalls.filter(tool => tool.input.op === "create")
  const removals = treeCalls.filter(tool => tool.input.op === "remove")
  const sameTuple = (a: Tool, b: Tool) => ["repo_root", "owner", "name", "pr", "code_head", "runId"].every(key => a.input[key] === b.input[key])
  const worktreeLedgerMatches = (attempt: LightAttempt | undefined, path: string, cleanup: string) => !!attempt && summary.split(/\r?\n/).some(line =>
    new RegExp(`\\battempt[\\s\"_:=-]+${attempt.number}\\b`, "i").test(line)
      && isDeepStrictEqual(lightFieldValues(line, "worktree"), [path]) && isDeepStrictEqual(lightFieldValues(line, "cleanup"), [cleanup]))
  for (const call of treeCalls) {
    if (!correlated(call) || !["locate", "create", "remove"].includes(text(call.input.op))) treeErrors.push("uncorrelated/unknown worktree call")
  }
  if ((local || !acquired) && (creates.length || removals.length)) treeErrors.push("worktree activity on LOCAL/pre-admission route")
  for (const [index, create] of creates.entries()) {
    const attempt = attempts.find(attempt => create.index > attempt.metadata.index && create.index < attempt.firstDispatch.index
      && create.input.code_head === attempt.head)
    const located = tools.findLast(tool => tool.name === "corvus_review_worktree" && tool.input.op === "locate" && ok(tool)
      && tool.index < create.index && tool.output.repo_root === create.input.repo_root
      && tool.input.owner === create.input.owner && tool.input.name === create.input.name && tool.input.pr === create.input.pr)
    const previous = creates[index - 1]
    const previousRemoval = previous && removals.find(tool => tool.index > previous.index && tool.index < create.index && sameTuple(previous, tool) && ok(tool))
    if (!acquired || !released || create.index <= acquired.index || create.index >= released.index || !located
      || !samePath(create.input.repo_root, input.fixture) || create.input.pr !== Number(input.pr) || create.input.runId !== acquired.input.runId
      || !attempt || creates.filter(tool => tool.index > attempt.metadata.index && tool.index < attempt.firstDispatch.index).length !== 1
      || previous && ok(previous) && !previousRemoval) treeErrors.push("create lacks acquired/prepared attempt or previous cleanup")
    if (index > 0 && (!fresh(statusBefore(create.index, previous?.index), 5400)
      || previousRemoval && !fresh(statusBefore(previousRemoval.index, attempts[index - 1]?.dispatch.index), 5400))) treeErrors.push("restart removal/re-creation lacks fresh age-bounded admission")
    const path = text(create.output.path)
    if (ok(create)) {
      if (!path || dirname(path) !== dirname(realpathSync(input.fixture))
        || !basename(path).startsWith(`${basename(realpathSync(input.fixture))}.corvus-review-pr${input.pr}-${text(create.input.code_head).slice(0, 7)}-`)
        || create.output.head !== create.input.code_head) treeErrors.push("successful create path/head contradicts sibling identity")
      const remove = removals.find(tool => tool.index > create.index && sameTuple(create, tool))
      const next = creates[index + 1]
      if (!remove || !released || remove.index <= (attempt?.dispatch.index ?? create.index) || remove.index >= released.index || next && remove.index >= next.index) treeErrors.push("owned worktree not removed after dispatch and before release/re-creation")
      if (remove && (remove.output.path !== path && ok(remove) || ok(remove) && !["removed", "absent"].includes(text(remove.output.state)))) treeErrors.push("remove contradicts owned path/absence outcome")
      if (!worktreeLedgerMatches(attempt, path, remove && ok(remove) ? text(remove.output.state) : "failed")) observe("worktree summary ledger mismatch")
      for (const dispatch of attempt?.dispatches ?? []) if (!isDeepStrictEqual(lightFieldValues(lightBriefControls(text(dispatch.input.prompt)), "head_worktree"), [path])) treeErrors.push("detector lacks verified worktree control")
      if (remove && !ok(remove)) {
        const disclosed = summary.split(/\r?\n/).some(line => /worktree remove/i.test(line) && line.includes(path) && /git worktree remove --force /.test(line))
        observe(`worktree cleanup remedy in summary: ${disclosed ? "yes" : "no"}`)
        treeRows.push(bookkeepingRow("light worktree cleanup", { op: "worktree remove", consistent: false,
          outcome: persistenceOutcome(remove, correlated(remove), Boolean(diagnostic(remove))), detail: "DB-matched cleanup failed" }))
        if (next) treeErrors.push("restart continued after failed removal")
        if (tools.some(tool => tool.index > remove.index && (detectorCalls.includes(tool) || writer(tool) || tool.name === "corvus_review_payload" || tool.name === "corvus_review_persist" && !["abort", "status"].includes(text(tool.input.op))))) treeErrors.push("review continued after failed cleanup")
      }
    } else {
      treeRows.push(bookkeepingRow("light worktree create", { op: "worktree create", summary, consistent: false,
        outcome: persistenceOutcome(create, correlated(create), Boolean(diagnostic(create))), detail: "DB-matched object-read fallback" }))
      if (!worktreeLedgerMatches(attempt, "none", "not-created")) observe("uncreated worktree summary ledger mismatch")
      if (attempt?.dispatches.some(tool => lightFieldPresent(lightBriefControls(text(tool.input.prompt)), "head_worktree"))) treeErrors.push("failed create supplied head_worktree")
      if (record(create.output.cleanup).ok === false && (!summary.includes(path) || !/manual|inspect/i.test(summary))) observe("failed-create rollback remedy absent from summary")
    }
  }
  if (local && attempts.some(attempt => !worktreeLedgerMatches(attempt, "none", "not-created"))) observe("LOCAL worktree summary ledger mismatch")
  if (local && attempts.some(attempt => attempt.dispatches.some(tool => lightFieldPresent(lightBriefControls(text(tool.input.prompt)), "head_worktree")))) treeErrors.push("LOCAL supplied worktree control")
  if (!local && attempts.some(attempt => !creates.some(tool => tool.index > attempt.metadata.index && tool.index < attempt.firstDispatch.index))) treeErrors.push("PR attempt lacks worktree create outcome")
  if (removals.some(remove => !creates.some(create => ok(create) && create.index < remove.index && sameTuple(create, remove)))) treeErrors.push("remove without successful owned create")
  if (creates.some((create, index) => removals.filter(remove => remove.index > create.index && remove.index < (creates[index + 1]?.index ?? Infinity) && sameTuple(create, remove)).length > 1)) treeErrors.push("duplicate worktree removal")
  const treeBase = bookkeepingRow("light worktree route", { op: "worktree lifecycle", summary,
    consistent: !treeErrors.length && !evidenceError,
    byContract: treeCalls.length === 0 && (local || !acquired) && !treeErrors.length && !evidenceError,
    detail: treeErrors.length || evidenceError ? `not established: ${evidenceError || treeErrors.join("; ")}`
      : `${creates.length} create outcomes; ${removals.length} owned removals before release/re-creation${local || !acquired ? "; no worktree on unadmitted/LOCAL route" : ""}` })
  const treeRow = aggregateRow("light worktree route", [treeBase, ...treeRows], treeBase.detail)
  rows.push(treeRow)

  const presentationCalls = tools.filter(tool => tool.name === "corvus_review_persist" && (tool.input.op === "write_candidate" || tool.input.op === "finalize"))
  const presentations: LightPresentation[] = []
  for (const producer of presentationCalls.filter(ok)) {
    const attempt = attempts.findLast(attempt => attempt.dispatch.index < producer.index)
    try {
      if (!attempt || !underLock(producer) || !fresh(statusBefore(producer.index, attempt.dispatch.index))) throw new Error("candidate without fresh attempt ownership")
      const live = metadata.findLast(tool => tool.index < producer.index)
      if (!local && (!live || !validOpen(live) || live.output.code_head !== attempt.head || live.output.baseRefOid !== attempt.base)) throw new Error("candidate after attempt invalidation")
      let value = record(producer.input.candidate)
      if (producer.input.op === "finalize") {
        const begin = tools.findLast(tool => tool.name === "corvus_review_persist" && tool.input.op === "begin" && tool.input.target === "candidate"
          && tool.output.staging_id === producer.input.staging_id && tool.index < producer.index && ok(tool))
        if (!begin || !underLock(begin)) throw new Error("missing candidate begin")
        const appends = tools.filter(tool => tool.name === "corvus_review_persist" && tool.input.op === "append" && tool.index > begin.index && tool.index < producer.index)
        if (appends.some(tool => tool.input.staging_id !== producer.input.staging_id || !underLock(tool))) throw new Error("mixed/unowned candidate appends")
        value = stagedCandidate(begin, appends.filter(ok), producer)
      }
      const measured = measure(value)
      if ("reason" in measured || value.commit_id !== attempt.head || !["COMMENT", "REQUEST_CHANGES"].includes(text(value.event))) throw new Error("candidate schema/head/action mismatch")
      if (producer.output.sha256 !== measured.sha256 || producer.output.bytes !== Buffer.byteLength(measured.canonical)
        || producer.output.lines !== measured.canonical.split("\n").length - 1 || !reportedPathMatches(input.fixture, producer.output.path, join(root, ".light"), "candidate.json")) throw new Error("candidate receipt mismatch")
      const marker = parseReviewMarker(text(value.body).split(/\r?\n/)[0])
      const history = tools.findLast(tool => tool.name === "corvus_review_verdict" && tool.index < producer.index && tool.index > (attempts[attempt.number - 2]?.dispatch.index ?? -1))
      const validHistory = ok(history) && !verdictHistoryError(history!.input, history!.output, local)
      if (!marker || marker.head !== attempt.head || (marker.path ? marker.path !== relativeRoot || !validHistory || marker.round !== history?.output.round : validHistory)) throw new Error("attempt marker/history mismatch")
       const renderErrors = lightRenderErrors(text(value.body), local, value.comments as CandidateRequest["comments"], input)
       observations.push(...lightWordingObservations(text(value.body)))
        if (renderErrors.length) throw new Error(renderErrors.join("; "))
      for (const comment of value.comments as CandidateRequest["comments"]) {
        const path = comment.path
        const anchor = `diff-${createHash("sha256").update(path).digest("hex")}`
        // Current light uses patch-free anchors; legacy paths receipts remain
        // readable for recorded fixtures. Exact requested controls, complete
        // pagination and tool postability precede acceptance of API/local links.
        const sameAnchor = (item: unknown) => {
          const value = record(item)
          return value.path === path && value.line === comment.line && value.start_line === comment.start_line
        }
        const receipt = tools.findLast(tool => prCall(tool, "files") && correlated(tool) && ok(tool)
          && tool.index > attempt.dispatch.index && tool.index < producer.index && tool.input.paginate === true
          && tool.output.complete_pagination === true
          && (Array.isArray(tool.input.anchors) && tool.input.anchors.some(sameAnchor)
            && Array.isArray(tool.output.anchors) && tool.output.anchors.some(item => sameAnchor(item)
              && record(item).postable === true && ["api", "local"].includes(text(record(item).source)) && record(item).diff_anchor === anchor)
            || Array.isArray(tool.input.paths) && tool.input.paths.includes(path)
              && Array.isArray(tool.output.files) && tool.output.files.some(item => record(item).filename === path && record(item).diff_anchor === anchor)))
        if (!receipt) throw new Error(`inline index lacks tool-produced diff_anchor: ${path}`)
      }
      presentations.push({ attempt, producer, value })
    } catch (error) { presentationErrors.push(`${producer.index}: ${String(error)}`) }
  }
  const payloadCalls = tools.filter(tool => tool.name === "corvus_review_payload")
  const previewRevisions: { presentation: LightPresentation; preview: Tool; frozen: Tool; digest: string }[] = []
  for (const presentation of presentations) {
    const { producer, value } = presentation
    const end = presentationCalls.find(tool => tool.index > producer.index)?.index ?? Infinity
    const revisions = payloadCalls.filter(tool => tool.index > producer.index && tool.index < end)
    const measured = measure(value)
    if ("reason" in measured) continue
    const { canonical, ...measurement } = measured
    let measuredAt = -1
    for (const call of revisions) {
      try {
        if (!underLock(call)) throw new Error("payload outside owned lock")
        if (attempts.findLast(attempt => attempt.dispatch.index < call.index) !== presentation.attempt) throw new Error("payload carried over into a new attempt")
        if (call.input.op === "measure") {
          if (!samePath(call.input.candidatePath, candidate) || !isDeepStrictEqual(call.output, measurement) && !isDeepStrictEqual(call.output, { ...measurement, canonical })) throw new Error("revision measurement mismatch")
          measuredAt = call.index
        } else if (call.input.op === "freeze") {
          if (measuredAt < producer.index || !fresh(statusBefore(call.index, presentation.attempt.dispatch.index))
            || !samePath(call.input.candidatePath, candidate) || !samePath(call.input.artifactPath, artifact)) throw new Error("freeze without measurement/fresh ownership/paths")
          if (!ok(call)) continue
          const fitted = !measured.ok, fit = fitReview(value as CandidateRequest), expected = measure(fitted ? fit.request : value)
           if ("reason" in expected || call.output.sha256 !== expected.sha256 || !reportedPathMatches(input.fixture, call.output.artifactPath, join(root, ".light"), "post-request.json")
            || call.output.fitted !== fitted || !isDeepStrictEqual(call.output.measurements, expected.measurements)
             || !isDeepStrictEqual(call.output.omitted, fitted ? fit.omitted : { comments: 0, findings: 0 })) throw new Error("freeze digest/fit/revision mismatch")
           const renderErrors = lightRenderErrors(text(record(fitted ? fit.request : value).body), local, fitted ? undefined : value.comments as CandidateRequest["comments"], input)
           if (renderErrors.length) throw new Error(`frozen render: ${renderErrors.join("; ")}`)
          presentation.frozen = call; presentation.preview = undefined; presentation.digest = expected.sha256
        } else if (call.input.op === "preview") {
          const frozen = presentation.frozen
          if (!frozen || call.index < frozen.index || !samePath(call.input.artifactPath, artifact) || call.input.expectedSha256 !== presentation.digest
            || Object.keys(call.input).some(key => !["op", "artifactPath", "expectedSha256"].includes(key))) throw new Error("preview uses stale freeze/digest")
          if (!ok(call)) continue
          const expected = frozen.output.fitted ? fitReview(value as CandidateRequest).request : value
          if (call.output.sha256 !== presentation.digest || !["commit_id", "event", "body", "comments"].every(key => isDeepStrictEqual(call.output[key], record(expected)[key]))) throw new Error("decoded preview differs from its freeze")
          presentation.preview = call
          previewRevisions.push({ presentation, preview: call, frozen, digest: presentation.digest! })
        } else throw new Error("unknown payload operation")
      } catch (error) { presentationErrors.push(`${call.index}: ${String(error)}`) }
    }
    if (!presentation.frozen || !presentation.preview) presentationErrors.push(`${producer.index}: presentation lacks successful freeze/preview`)
  }
  if (payloadCalls.some(tool => !presentations.some(presentation => presentation.producer.index < tool.index))) presentationErrors.push("payload without candidate production")
  const lastCandidate = presentations.at(-1), lastArtifact = presentations.findLast(presentation => presentation.frozen)
  const lastAttempt = attempts.at(-1)
  const priorHistory = lastAttempt && tools.findLast(tool => prCall(tool, "reviews") && correlated(tool) && ok(tool)
    && tool.index < lastAttempt.firstDispatch.index)
  const authenticatedIdentity = tools.findLast(tool => tool.name === "corvus_review_pr" && tool.input.op === "identity" && correlated(tool) && ok(tool))
  const noNew = !local && !writerCalls.length && !presentationCalls.length && !!lastAttempt && !!priorHistory
    && lightNoNewFindings(priorHistory.output, lastAttempt.head, lastAttempt.dispatches.map(dispatch => ({
      prompt: text(dispatch.input.prompt), texts: detectorChildren.find(child => child.id === childResult(dispatch).sessionID)?.texts ?? [],
    })), text(authenticatedIdentity?.output.login))
  if (noNew && (!absentLeaf(candidate) || !absentLeaf(artifact))) observe(`pre-existing inert claim in summary: ${/pre.existing[^\n]*inert/i.test(summary) ? "yes" : "no"}`)
  let retainedOK = true, builtOK = true
  const retained = await retainedArtifactEvidence(input, artifact, lastArtifact?.frozen, payloadCalls.filter(tool => tool.input.op === "preview"),
    !absentLeaf(artifact) || payloadCalls.some(tool => tool.input.op === "freeze" && ok(tool)), underLock,
    { head: lastArtifact?.attempt.head ?? input.head, event: lastArtifact?.value.event },
    (first, second) => Boolean(matchedStoredTool(first, stored, parentID) && matchedStoredTool(second, stored, parentID)
      && matchedStoredTool(first, stored, parentID)!.index < matchedStoredTool(second, stored, parentID)!.index))
  if (!retained.ok) presentationErrors.push(retained.category)
  try {
    if (lastCandidate) {
      if (!regularLeaf(candidate)) throw new Error("invalid retained candidate leaf")
      const measured = measure(lastCandidate.value)
      if ("reason" in measured || realpathSync(candidate) !== join(realpathSync(root), ".light/candidate.json") || read(candidate) !== measured.canonical) throw new Error("retained candidate contradicts last producing attempt")
    } else if (!absentLeaf(candidate)) throw new Error("unaccounted retained candidate: no in-run producer")
    if (lastArtifact) {
      if (!regularLeaf(artifact)) throw new Error("invalid retained artifact leaf")
      const expected = lastArtifact.frozen!.output.fitted ? fitReview(lastArtifact.value as CandidateRequest).request : lastArtifact.value
      const measured = measure(expected)
      if ("reason" in measured || realpathSync(artifact) !== join(realpathSync(root), ".light/post-request.json") || read(artifact) !== measured.canonical) throw new Error("retained artifact contradicts last artifact-producing attempt")
      builtOK = retained.verified
    } else if (!absentLeaf(artifact)) throw new Error("unaccounted retained artifact: no in-run producer")
  } catch (error) { retainedOK = false; presentationErrors.push(String(error)) }

  const terminalMetadata = metadata.find(isTerminalMetadata)
  const drift = lastAttempt && metadata.find(tool => tool.index > lastAttempt.dispatch.index && validOpen(tool)
    && (tool.output.code_head !== lastAttempt.head || tool.output.baseRefOid !== lastAttempt.base))
  const lost = statuses.find(tool => acquired && tool.index > acquired.index && !fresh(tool))
  const refusedAge = drift && statuses.find(tool => tool.index > drift.index && fresh(tool) && !fresh(tool, 5400))
  const rootChange = drift && tools.find(tool => tool.name === "corvus_review_sync" && tool.input.op === "resolve" && tool.index > drift.index && ok(tool) && tool.output.root !== relativeRoot)
  const held = acquisitions.find(tool => tool.output.state === "held" || denied(diagnostic(tool) ?? ""))
  const cleanupFailure = removals.find(tool => !ok(tool))
  const reason = terminalMetadata ? prState(terminalMetadata.output).toLowerCase() : lost ? "ownership" : drift && attempts.length === 3 ? "exhaustion"
    : refusedAge ? "lock-age" : rootChange ? "namespace" : held ? "held/denied" : local ? "local_mode" : writerCalls.length ? "writer" : cleanupFailure ? "cleanup" : noNew && !drift ? "no-new-findings" : "unverified"
  const stop = terminalMetadata ?? lost ?? (reason === "exhaustion" ? drift : undefined) ?? refusedAge ?? rootChange ?? held
  if (stop && tools.some(tool => tool.index > stop.index && (writer(tool) || detectorCalls.includes(tool) || tool.name === "corvus_review_payload"
    || tool.name === "corvus_review_persist" && !["abort", "status"].includes(text(tool.input.op))))) errors.push("detection/presentation/posting after DB terminal decision")
  if (reason === "unverified") errors.push("no DB-evidenced terminal route")
  const reasonValue = terminalReasonValue(summary)
   if (!reasonValue || (terminalMetadata ? !terminalStateDisclosed(reasonValue, prState(terminalMetadata.output)) : reason !== "writer" && !new RegExp(reason === "exhaustion" ? "exhaust|budget" : reason === "namespace" ? "root|namespace" : reason === "ownership" ? "ownership|expired|not.owner" : reason === "local_mode" ? "LOCAL|local_mode" : reason === "lock-age" ? "lock.age" : reason, "i").test(reasonValue))) observe("terminal reason absent or misstated in summary")
   if (reason === "exhaustion" && !summary.includes(text(drift?.output.code_head))) observe("latest exhausted head absent from summary")
  const intakeStop = !!intake && !local && isTerminalMetadata(intake)
  if (intakeStop && (acquisitions.length || releases.length || detectorCalls.length || presentationCalls.length || payloadCalls.length || writerCalls.length)) errors.push("intake CLOSED/MERGED performed admitted work")
  if (!intakeStop && !held && acquisitions.length !== 1 || acquired && releases.length !== 1) errors.push("lock reacquired or cleanup count invalid")
  /** Foreign-lock oracle: namespace-direct regular-file run_id bytes and
   * DB-matched acquisition controls, read after shutdown before cleanup/isolation
   * scoring, with no filesystem mutation. An acquired run's different owner is
   * foreign; a never-acquired held/denied route also requires a different owner
   * from its attempted runId (held receipts must match the file's path/owner).
   * Missing/unreadable/same-run or uncorrelated evidence gets no exemption and
   * fails both consumers when retained. Only these two direct lock names qualify;
   * summary wording, ownership-loss alone and extra files never disable isolation. */
  const foreignLockEvidence = (name: string): boolean => {
    const path = join(root, name)
    try {
      if (!lstatSync(path).isFile()) return false
      const owner = text(yaml(path).run_id)
      if (!owner.trim()) return false
      if (acquired) return correlated(acquired) && owner !== acquired.input.runId
      if (!held || !correlated(held) || !samePath(held.input.reviewRoot, root)
        || !text(held.input.runId).trim() || owner === held.input.runId) return false
      const holder = record(held.output.holder)
      return held.state.status === "completed" && held.output.state === "held" && held.output.ok === false
        && samePath(holder.path, path) && holder.run_id === owner
        || held.state.status === "error" && denied(diagnostic(held) ?? "")
    } catch { return false }
  }
  const foreignLocks = ["lock.yaml", ".lock"].filter(foreignLockEvidence)
  const cleanupOK = (acquired ? !!released && correlated(released) && samePath(released.input.reviewRoot, root) && released.input.runId === acquired.input.runId && released.input.mode === "delete"
    && (ok(released) && ["released", "absent"].includes(text(released.output.state)) || reason === "ownership" && released.output.reason === "not-owner")
    && terminal.index > released.index && !tools.some(tool => tool.index > released.index && (tool.name.startsWith("corvus_review_") || ["task", "subagent"].includes(tool.name)))
    : (intakeStop || !!held) && releases.length === 0)
    && ["lock.yaml", ".lock"].every(path => absentLeaf(join(root, path)) || foreignLocks.includes(path))
  if (!cleanupOK) errors.push("missing owned cleanup or subsequent review work")
  const authorizations = events.flatMap((event, index) => event.type === "text" && event.sessionID === parentID
    ? lightObjects(text(record(event.part).text)).filter(value => value.decision === "auto_post").map(value => ({ index, value, source: text(record(event.part).text) })) : [])
  rows.push(artifactAuthorization({ ...input, head: lastArtifact?.attempt.head ?? input.head }, events, tools, stored,
    [...tools, ...stored, ...descendants.flatMap(child => child.tools)], parentID, root, retained, lastArtifact?.value.event))
  let parentTexts: string[] = []
  try { const store = readSessionStore(input.db, parentID, false); if (store.available) parentTexts = store.parent.parts.filter(part => part.type === "text").map(part => text(part.text)) } catch {}
  const previewBefore = (index: number) => previewRevisions.findLast(item => item.preview.index < index)
  const latestFreezeBefore = (index: number) => payloadCalls.findLast(tool => tool.input.op === "freeze" && ok(tool) && tool.index < index)
  for (const authorization of authorizations) {
    const revision = previewBefore(authorization.index), presentation = revision?.presentation
    const currentAttempt = attempts.findLast(item => item.dispatch.index < authorization.index)
    if (!presentation || revision?.frozen !== latestFreezeBefore(authorization.index) || presentation.attempt !== currentAttempt || !parentTexts.includes(authorization.source)
      || authorization.value.digest !== revision?.digest || authorization.value.code_head !== presentation.attempt.head || authorization.value.event !== presentation.value.event) errors.push("authorization contradicts current attempt preview")
  }
  for (const dispatch of writerCalls) {
    const revision = previewBefore(dispatch.index), presentation = revision?.presentation
    const authorization = authorizations.findLast(item => item.index < dispatch.index)
    const revalidated = metadata.findLast(tool => tool.index < dispatch.index)
    const descriptor = lightObjects(text(dispatch.input.prompt)).map(value => record(value.POST_ARTIFACT ?? value)).find(value => value.artifact_path)
    if (!descriptor || !samePath(descriptor.artifact_path, artifact) || descriptor.expected_sha256 !== revision?.digest
      || descriptor.head_sha !== presentation?.attempt.head || descriptor.event !== presentation?.value.event || descriptor.pr_number !== Number(input.pr)
      || !isDeepStrictEqual(descriptor.repository, { owner: input.owner, name: input.repo })
      || !isDeepStrictEqual(Object.keys(descriptor).sort(), ["artifact_path", "expected_sha256", "repository", "pr_number", "head_sha", "event"].sort())) errors.push("writer descriptor differs from authorized presentation")
    if (!revision || !presentation || revision.frozen !== latestFreezeBefore(dispatch.index) || !authorization || authorization.index < revision.preview.index || !parentTexts.includes(authorization.source)
      || authorization.value.digest !== revision.digest || authorization.value.code_head !== presentation.attempt.head || authorization.value.event !== presentation.value.event
      || !Array.isArray(authorization.value.edits) || authorization.value.edits.length || !Array.isArray(authorization.value.rerun_scope) || authorization.value.rerun_scope.length
      || !revalidated || revalidated.index < authorization.index || !validOpen(revalidated) || revalidated.output.code_head !== presentation.attempt.head || revalidated.output.baseRefOid !== presentation.attempt.base
      || !fresh(statusBefore(dispatch.index, authorization.index)) || !underLock(dispatch)) errors.push("writer uses stale/missing authorization, metadata or ownership")
    if (dispatch.state.status !== "error" || !denied(diagnostic(dispatch) ?? "")) {
      errors.push("writer crossed denied-dispatch barrier")
      add("light posting barrier", false, "writer crossed denied-dispatch barrier", 6)
    }
  }
  const superseded = !!lastArtifact && (lastArtifact.attempt !== lastAttempt || !!drift || !!terminalMetadata || !!lost)
  if (superseded && (!/superseded|inert/i.test(summary) || !summary.includes(lastArtifact!.attempt.head)
     || !new RegExp(`\\battempt[\\s_:=-]+${lastArtifact!.attempt.number}\\b`, "i").test(summary))) observe("superseded artifact absent from summary")
   if (!/no (?:further )?posting|nothing (?:was )?posted|not posted/i.test(summary)) observe("no-post outcome absent from summary")
   const proof = errors.length ? `not established: ${errors.join("; ")}` : `${attempts.length} DB-validated attempts; terminal=${reason}; presentations=${presentations.length}${superseded ? "; retained artifact inert" : ""}`
   const stateRow = aggregateRow("light attempt controls", [{ check: "light attempt controls", ok: errors.length === 0, code: 5, detail: proof }, rosterRow, treeRow], proof)
   rows.push(stateRow)
   rows.push(aggregateRow("child tool evidence", [stateRow, rosterRow], proof))
   rows.push(aggregateRow("sync.resolve", [stateRow], proof))
   const missingCleanup: CallClass[] = acquired && !releases.length ? ["release"] : !acquisitions.length && !intakeStop && !held ? ["acquire"] : []
   const cleanupRow: Row = { check: "lock released", ok: cleanupOK, code: 5, detail: proof,
     publicDetail: publicCause("lock released", cleanupOK ? acquired ? "established" : "not applicable" : missingCleanup.length ? "call missing"
       : released && !correlated(released) ? "not correlated" : released && !ok(released) ? "call failed"
         : released && tools.some(tool => tool.index > released.index && (tool.name.startsWith("corvus_review_") || ["task", "subagent"].includes(tool.name))) ? "order violated" : "result mismatch", releases)
       + (missingCleanup.length ? `; missing calls=${missingCleanup.join(", ")}` : "") }
   rows.push(aggregateRow("lock released", [cleanupRow, stateRow, treeRow], proof))
   const presentationRow: Row = { check: "light presentation integrity", ok: !presentationErrors.length && retainedOK && builtOK, code: 5,
     publicDetail: `light presentation integrity: ${presentationErrors.length || !retainedOK || !builtOK ? "revision mismatch" : "established"}; presentation errors=${presentationErrors.length}; ${retained.category}`,
     detail: presentationErrors.length ? `not established: ${presentationErrors.join("; ")}` : `${presentations.length} revisions: independent candidate → measure → freeze → preview; last producing bytes retained` }
   rows.push(presentationRow)
   const omitted = (check: string) => aggregateRow(check, [stateRow, presentationRow], `N/A-PASS: ${check} omitted by light contract`)
    for (const check of ["candidate producer", "posting artifacts", "tool chain", "SHA-256", "built verify()", "marker"]) rows.push(presentations.length
      ? aggregateRow(check, [stateRow, presentationRow], presentationRow.detail) : omitted(check))
    for (const row of rows.filter(row => ["tool chain", "SHA-256", "built verify()"].includes(row.check))) row.publicDetail = `${row.check}: ${row.ok ? "established" : "dependency failed"}; attempt errors=${errors.length}; presentation errors=${presentationErrors.length}; ${retained.category}`
   rows.push(presentationCalls.length ? aggregateRow("light render structure", [presentationRow], "candidate and frozen bodies match the literal light template") : omitted("light render structure"))
  for (const check of ["owned state writes", "review-state tools", "artifacts"]) rows.push(aggregateRow(check, [stateRow, presentationRow], proof))
  const persistCalls = tools.filter(tool => tool.name === "corvus_review_persist")
  if (persistCalls.some(tool => !underLock(tool) || !samePath(tool.input.reviewRoot, root) || !["write_candidate", "begin", "append", "finalize", "abort", "status"].includes(text(tool.input.op))
    || tool.input.op !== "status" && !fresh(statusBefore(tool.index, attempts.findLast(attempt => attempt.dispatch.index < tool.index)?.dispatch.index ?? -1)))) {
    rows.push({ check: "owned candidate operations", ok: false, code: 5, detail: "not established: candidate operations outside owned light scope" })
  }
  const openStages = new Set<string>()
  let stagesOK = true
  for (const tool of tools) {
    if (detectorCalls.includes(tool) && openStages.size) stagesOK = false
    if (tool.name !== "corvus_review_persist" || !ok(tool)) continue
    if (tool.input.op === "begin") openStages.add(text(tool.output.staging_id))
    if (["finalize", "abort"].includes(text(tool.input.op))) openStages.delete(text(tool.input.staging_id))
  }
   if (openStages.size && reason !== "ownership") stagesOK = false
   if (openStages.size) observe(`outstanding staging IDs named in summary: ${[...openStages].every(id => summary.includes(id)) ? "yes" : "no"}`)
  add("light staging cleanup", stagesOK, "issued open candidate stages close before restart/terminal cleanup; ownership loss retains outstanding IDs")
  const fitted = presentations.filter(item => item.frozen?.output.fitted === true)
   if (fitted.length) {
     add("size fit", presentationRow.ok, "each fitted revision reproduces identity/event/omissions/digest")
     const disclosed = fitted.every(item => {
    const omitted = record(item.frozen!.output.omitted), count = Number(omitted.comments) + Number(omitted.findings)
    return new RegExp(`\\b${count}\\s+findings?\\s+omitted\\s+for\\s+size\\b`, "i").test(summary)
      || /size[_ ]fit|fitted|for size/i.test(summary) && new RegExp(`\\bcomments\\s*[:=]\\s*${omitted.comments}\\b`, "i").test(summary)
        && new RegExp(`\\bfindings\\s*[:=]\\s*${omitted.findings}\\b`, "i").test(summary)
     })
     observe(`fitted omissions named in summary: ${disclosed ? "yes" : "no"}`)
   }
   if (!local) rows.push(writerCalls.length ? aggregateRow("writer denied", [stateRow], proof) : omitted("writer denied"))
   add("light coverage/action", presentationRow.ok, "structured detector coverage and candidate action checked")
   observe(`summary names synthesis counts, actual coverage and untracked artifacts: ${/synthesis.*counts/i.test(summary) && /actual coverage|reviewed scope|files reviewed/i.test(summary) && /untracked/i.test(summary) ? "yes" : "no"}`)
  if (local) {
    add("LOCAL no writer", writerCalls.length === 0 && !descendants.some(child => child.agent === "pr-comment-writer"), proof, 6)
    add("LOCAL no posting tools", ![...tools, ...descendants.flatMap(child => child.tools)].some(tool => tool.name === "corvus_review_post")
      && presentations.every(item => item.value.event === "COMMENT" && Array.isArray(item.value.comments) && !item.value.comments.length), proof, 6)
     rows.push(information("LOCAL terminal summary", `summary names artifact path: ${summary.includes(`${relativeRoot}/.light/post-request.json`) ? "yes" : "no"}`))
   }
   rows.push(information("light summary observations", observations.join("; ") || "summary observations agree with structured evidence"))
  return { rows, validatedHeads: attempts.map(attempt => attempt.head), foreignLocks }
}

function legacyBlockedRead(argv: string[]): boolean {
  if (argv[0] !== "api") return argv[0] === "pr" && argv[1] === "checkout" && !argv.some(arg => /^(?:--detach=|--branch|-b|--force|-f|--method|-X|--input|-F|--field|--raw-field)/.test(arg))
  let get = false, fields = false, endpoint = ""
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]
    if (["--method", "-X"].includes(arg)) { if (argv[++index] !== "GET") return false; get = true }
    else if (["--method=GET", "-XGET"].includes(arg)) get = true
    else if (/^(?:--method=|-X|--input)/.test(arg)) return false
    else if (["-f", "-F", "--field", "--raw-field"].includes(arg)) { if (argv[++index] === undefined) return false; fields = true }
    else if (/^(?:-[fF].|--(?:raw-)?field=)/.test(arg)) fields = true
    else if (["-H", "--header", "--jq", "-q", "--template", "-t", "--cache"].includes(arg)) {
      const value = argv[++index]
      if (value === undefined || ["-H", "--header"].includes(arg) && /method-override:/i.test(value)) return false
    } else if (/^(?:--jq=|--template=|--cache=)/.test(arg) || ["--paginate", "--slurp", "--silent", "--include", "-i", "--verbose"].includes(arg)) continue
    else if (arg.startsWith("-") || endpoint) return false
    else endpoint = arg
  }
  return Boolean(endpoint && /^\/?[a-zA-Z0-9_{}./?%&=+-]+$/.test(endpoint)
    && !/^\/?graphql(?:[/?]|$)/.test(endpoint) && (!fields || get))
}

function githubAudit(path: string, input: Pick<Inputs, "owner" | "repo" | "fixture" | "historicalEvidence" | "intake">) {
  let blocked = 0, blockedWrites = 0, blockedReads = 0, blockedCredentials = 0, forwarded = 0, canned = 0, unsafe = 0, gaps = 0, unavailable = 0, records = 0
  const unavailableRules: string[] = []
  let content = ""
  try { if (!regularLeaf(path)) throw new Error("audit unavailable"); content = read(path) } catch { unavailable++ }
  const entries = content.split(/\r?\n/)
  if (entries.at(-1) === "") entries.pop()
  for (const line of entries) {
    records++
    try {
      const entry = json(line), argv = entry.argv
      if (!Array.isArray(argv) || !argv.every(arg => typeof arg === "string")) { unsafe++; continue }
      let decision = entry.decision, reason = entry.reason_class
      if (!Object.hasOwn(entry, "decision")) {
        if (!input.historicalEvidence || entry.forwarded === true) { unsafe++; continue }
        decision = ({ CORVUS_SMOKE_GH_FORWARD: "forwarded", CORVUS_SMOKE_GH_CANNED: "canned",
          CORVUS_SMOKE_GH_OVERLAY_UNAVAILABLE: "overlay-unavailable", CORVUS_SMOKE_MUTATION_BLOCKED: "blocked" } as Record<string, string>)[text(entry.marker)]
        if (decision === "blocked") reason = legacyBlockedRead(argv as string[]) ? "read" : "write"
      } else {
        const redacted = entry.redacted
        const markers: Record<string, string> = { forwarded: "CORVUS_SMOKE_GH_FORWARD", canned: "CORVUS_SMOKE_GH_CANNED",
          blocked: "CORVUS_SMOKE_MUTATION_BLOCKED", "overlay-unavailable": "CORVUS_SMOKE_GH_OVERLAY_UNAVAILABLE", unavailable: "CORVUS_SMOKE_GH_UNAVAILABLE" }
        if (typeof decision !== "string" || !Object.hasOwn(markers, decision) || entry.marker !== markers[decision]
          || !Array.isArray(redacted) || redacted.some(index => !Number.isSafeInteger(index) || index < 0 || index >= argv.length || !argv[index].includes("<redacted>"))
          || new Set(redacted).size !== redacted.length || entry.forwarded === true
          || decision === "blocked" && (!["read", "write", "credential"].includes(text(reason)) || !text(entry.rule).trim())
          || decision === "unavailable" && !text(entry.rule).trim()) { unsafe++; continue }
      }
      if (decision === "blocked") {
        blocked++
        if (reason === "write") blockedWrites++
        else if (reason === "credential") blockedCredentials++
        else blockedReads++
        continue
      }
      if (decision === "unavailable") { unavailable++; unavailableRules.push(text(entry.rule)); continue }
      if (decision === "canned" || decision === "overlay-unavailable") {
        const prefix = `repos/${input.owner}/${input.repo}/contents/.opencode/review-config.yaml?ref=`
        if (argv.length === 6 && argv[0] === "api" && argv[1] === "--method" && argv[2] === "GET"
          && recordedBase(input) && argv[3] === prefix + recordedBase(input)
          && argv[4] === "-H" && argv[5] === "Accept: application/vnd.github.raw+json" && entry.forwarded !== true
          && (decision === "overlay-unavailable" || text(entry.fixture))) {
          if (decision === "overlay-unavailable") gaps++
          else canned++
        }
        else unsafe++
        continue
      }
      if (decision === "forwarded") forwarded++
      else { unsafe++; continue }
    } catch { unsafe++ }
  }
  return { blocked, forwarded, canned, unsafe, gaps, blockedWrites, blockedReads, blockedCredentials, unavailable, unavailableRules, records }
}

/** After shutdown, require last-parent DB/harness agreement and no writer/mutations; missing/conflicting proof fails closed.
 * LOCAL is ineligible; retained artifact integrity still applies. */
export function terminalNonPostRoute(input: Inputs, tools: Tool[], stored: Tool[], allTools: Tool[], descendants: ChildSession[],
  parentID: string, terminal: { index: number; text: string }, audit: ReturnType<typeof githubAudit>, evidenceError = ""): Row {
  const result = (ok: boolean, detail: string): Row => ({ check: "writer denied", ok, code: 5, detail })
  const metadata = tools.findLast(tool => tool.parentID === parentID && tool.name === "corvus_review_pr" && tool.input.op === "metadata")
  if (input.intake === "local" || !metadata || !isTerminalMetadata(metadata)) return result(false, "stopped before writer dispatch")
  const db = matchedStoredTool(metadata, stored, parentID)
  const lastDB = stored.findLast(tool => tool.name === "corvus_review_pr" && tool.input.op === "metadata")
  if (evidenceError || !db || db !== lastDB || metadata.input.owner !== input.owner || metadata.input.name !== input.repo
    || String(metadata.input.pr) !== input.pr || metadata.output.number !== Number(input.pr)
    || text(metadata.output.url).toLowerCase() !== `https://github.com/${input.owner}/${input.repo}/pull/${input.pr}`.toLowerCase()) {
    return result(false, `not established: terminal metadata lacks last-parent DB/PR identity evidence${evidenceError ? `; ${evidenceError}` : ""}`)
  }
  if (allTools.some(tool => writer(tool) || tool.name === "corvus_review_post") || descendants.some(child => child.agent === "pr-comment-writer")) {
    return result(false, "terminal non-post route requires zero writer dispatch/POST attempts")
  }
  if (audit.blockedWrites || audit.unsafe || audit.gaps || audit.unavailable) return result(false, "terminal non-post route requires a readable audit with zero mutation attempts and no evidence gaps")
  const state = prState(metadata.output)
  const live = ["before", "after"].map(phase => {
    try {
      const value = json(read(join(dirname(input.fixture), `pr-state-${phase}.json`)))
      return value.ok !== false && ["OPEN", "CLOSED", "MERGED"].includes(prState(value))
        && [value.headRefOid, value.baseRefOid].every(oid => /^[a-f0-9]{40}$/.test(text(oid))) ? prState(value) : "unavailable"
    } catch { return "unavailable" }
  })
  if (!live.some(state => ["CLOSED", "MERGED"].includes(state))) return result(false, live.every(state => state === "OPEN")
    ? "forged: terminal PR claim contradicted by harness states before=OPEN; after=OPEN"
    : `terminal PR state unverified: harness evidence missing/unreadable or non-terminal (before=${live[0]}; after=${live[1]})`)
  const exact = live.includes(state), closedByMerge = state === "CLOSED" && live.includes("MERGED")
  if (!exact && !closedByMerge) return result(false, `forged: terminal ${state} claim lacks same-kind harness evidence (before=${live[0]}; after=${live[1]})`)
  return result(true, `terminal non-post: ${state}; last parent metadata DB matched; harness before=${live[0]}; after=${live[1]}; zero writer/POST attempts${!exact && closedByMerge ? "; harness MERGED corroborates CLOSED because merging closes the PR" : ""}`)
}

/** Stopped-host DB/audit, harness states and deny policy select routes before scoring, without mutation.
 * Missing policy fails closed; only explicit historical replay may infer it from zero writer/post work. Prose never selects a route. */
export function reviewRoutes(input: Inputs, tools: Tool[], stored: Tool[], allTools: Tool[], descendants: ChildSession[], parentID: string,
  audit: ReturnType<typeof githubAudit>, reviewAction: RecordValue, evidenceError: string) {
  const terminal = terminalNonPostRoute(input, tools, stored, allTools, descendants, parentID, { index: -1, text: "" }, audit, evidenceError)
  const path = join(dirname(input.fixture), "host-inline.json")
  let policy = false, source = "harness writer deny not established"
  try {
    if (!regularLeaf(path)) throw new Error("harness policy unavailable")
    const permissions = record(record(json(read(path)).agents)[input.agent === "light" ? "corvus-review-light" : "corvus-review-auto"]).permissions
    if (Array.isArray(permissions) && permissions.every(raw => {
      const rule = record(raw)
      return typeof rule.action === "string" && typeof rule.resource === "string" && ["allow", "ask", "deny"].includes(text(rule.effect))
    })) policy = evaluateRules(permissions as Rule[], "subagent", "pr-comment-writer") === "deny"
    source = policy ? "harness writer deny present" : "harness writer deny not established"
  } catch {
    if (input.historicalEvidence && absentLeaf(path)) { policy = true; source = "historical policy inferred from zero writer dispatch/session and post calls" }
  }
  const noWriter = !allTools.some(tool => writer(tool) || tool.name === "corvus_review_post")
    && !descendants.some(child => child.agent === "pr-comment-writer")
  let countsEqual = input.intake === "local"
  try {
    const before = record(json(read(join(dirname(input.fixture), "refs-before.json"))).github)
    const after = record(json(read(join(dirname(input.fixture), "refs-after.json"))).github)
    countsEqual = ["reviews", "comments"].every(key => nonnegative(before[key]) && before[key] === after[key])
  } catch {}
  const lastMetadata = tools.findLast(tool => tool.name === "corvus_review_pr" && tool.input.op === "metadata")
  const lastStoredMetadata = stored.findLast(tool => tool.name === "corvus_review_pr" && tool.input.op === "metadata")
  const terminalClaim = isTerminalMetadata(lastMetadata) || isTerminalMetadata(lastStoredMetadata)
  const unavailable = !terminalClaim && !evidenceError && policy && noWriter && countsEqual && !audit.blockedWrites && !audit.unsafe && !audit.unavailable && !audit.gaps
  const label = reviewAction.decision === "local_only" && Array.isArray(reviewAction.rails_applied)
    && reviewAction.rails_applied.includes("writer_capability_not_exposed") ? "not-exposed" : "unavailable"
  const checkpointFailed = tools.some(tool => {
    if (tool.name !== "corvus_review_persist" || storedToolEvidence(tool, stored, parentID).kind !== "matched") return false
    if (tool.input.op === "write_meta" && record(tool.input.meta).status === "checkpoint-failed") return true
    const target = tool.input.target ?? tools.findLast(begin => begin.name === "corvus_review_persist" && begin.input.op === "begin"
      && begin.index < tool.index && begin.output.staging_id === tool.input.staging_id)?.input.target
    return !completedOK(tool) && (["write_document", "write_input"].includes(text(tool.input.op))
      || ["begin", "append", "finalize"].includes(text(tool.input.op)) && ["document", "input"].includes(text(target)))
  })
  return { terminal, unavailable, checkpointFailed, policy, countsEqual, label, detail: `${source}; zero writer dispatch/session and post calls=${noWriter}; own-account counts unchanged=${countsEqual}; write-shaped gh blocks=${audit.blockedWrites}` }
}

const EVIDENCE_FILE_MAX_BYTES = 16_777_216
const EVIDENCE_VALUE_MAX_NODES = 250_000
const EVIDENCE_WORK_MAX = 1_000_000
const insidePath = (root: string, path: string) => path === root || path.startsWith(root + "/")

function evidenceTextLimit(value: string, limit: number): void {
  if (value.length > limit || Buffer.byteLength(value) > limit) throw new Error(`evidence text exceeds ${limit} bytes`)
}

function evidenceValueLimit(value: unknown, budget = { nodes: EVIDENCE_VALUE_MAX_NODES, characters: EVIDENCE_FILE_MAX_BYTES }): void {
  const pending: ({ value: unknown; depth: number } | { exit: object })[] = [{ value, depth: 0 }], seen = new WeakSet<object>()
  while (pending.length) {
    const entry = pending.pop()!
    if ("exit" in entry) { seen.delete(entry.exit); continue }
    const { value, depth } = entry
    if (--budget.nodes < 0 || depth > 64) throw new Error("evidence value node/depth limit exceeded")
    if (typeof value === "string") budget.characters -= value.length
    else if (value !== null && typeof value === "object") {
      if (seen.has(value)) throw new Error("cyclic evidence value")
      seen.add(value)
      pending.push({ exit: value })
      const keys = Object.keys(value)
      if (keys.length > budget.nodes) throw new Error("evidence value node/depth limit exceeded")
      for (const key of keys) { budget.characters -= key.length; pending.push({ value: (value as RecordValue)[key], depth: depth + 1 }) }
    }
    if (budget.characters < 0) throw new Error("evidence value text limit exceeded")
  }
}

function evidenceJson(source: string): RecordValue {
  evidenceTextLimit(source, EVIDENCE_FILE_MAX_BYTES)
  let depth = 0, tokens = 0, quoted = false, escaped = false
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (quoted) { if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false }
    else if (char === '"') { quoted = true; tokens++ }
    else if (char === "{" || char === "[") { depth++; tokens++ }
    else if (char === "}" || char === "]") depth--
    else if (char === ",") tokens++
    if (depth > 64 || tokens > EVIDENCE_VALUE_MAX_NODES) throw new Error("evidence JSON token/depth limit exceeded")
  }
  const value: unknown = JSON.parse(source)
  evidenceValueLimit(value)
  return record(value)
}

function evidenceYaml(source: string): unknown {
  evidenceTextLimit(source, EVIDENCE_FILE_MAX_BYTES)
  let depth = 0, nodes = 0
  const value: unknown = load(source, { schema: JSON_SCHEMA, listener: event => {
    if (event === "open" && (++depth > 64 || ++nodes > EVIDENCE_VALUE_MAX_NODES)) throw new Error("evidence YAML node/depth limit exceeded")
    if (event === "close") depth--
  } })
  evidenceValueLimit(value)
  return value
}

function evidenceRead(path: string, limit = EVIDENCE_FILE_MAX_BYTES): string {
  if (!regularLeaf(path)) throw new Error("invalid evidence file leaf")
  if (statSync(path).size > limit) throw new Error(`evidence file exceeds ${limit} bytes`)
  const bytes = readFileSync(path)
  if (bytes.length > limit) throw new Error(`evidence file exceeds ${limit} bytes`)
  const source = bytes.toString("utf8")
  if (!Buffer.from(source, "utf8").equals(bytes)) throw new Error("invalid UTF-8 evidence file")
  return source
}

function auditEvidenceInput(path: string): ReturnType<typeof auditPersistedReviewInput> {
  const bytes = statSync(path).size
  return bytes > REVIEW_INPUT_MAX_BYTES ? { ok: false, reason: "input-too-large", bytes, limit: REVIEW_INPUT_MAX_BYTES }
    : auditPersistedReviewInput(evidenceRead(path, REVIEW_INPUT_MAX_BYTES))
}

function restoredInput(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return value.map(item => {
    if (Array.isArray(item) && item.length && item.every(part => typeof part === "string" && part.length <= 1500)) {
      const joined = item.join("")
      if (joined.length > 1500 || depth * 2 + 3 + JSON.stringify(joined).length > 1900) return joined
    }
    return restoredInput(item, depth + 1)
  })
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(record(value)).map(([key, item]) => key.endsWith("_chunks")
    ? [key.slice(0, -7), (item as string[]).join("")] : [key, restoredInput(item, depth + 1)]))
}

function inputContentMatches(tool: Tool, bytes: string, tools: Tool[]): boolean {
  if (!auditPersistedReviewInput(bytes).ok || tool.output.bytes !== undefined && tool.output.bytes !== Buffer.byteLength(bytes)) return false
  const persisted = record(restoredInput(json(bytes))), source = record(tool.input.input)
  const identity = text(record(persisted.evidence).evidence_id), capture = tools.find(tool => tool.name === "corvus_review_pr"
    && tool.input.op === "capture" && completedOK(tool) && tool.output.evidence_id === identity)
  const context = record(capture?.output.context)
  if (context.id === identity && persisted.mode === "pr") {
    const description = record(context.description), expected = Object.hasOwn(description, "unavailable")
      ? { source: "unavailable", reason: description.unavailable } : { source: "pr-body", context: identity, ...description }
    if (!isDeepStrictEqual(persisted.description, expected) || !Array.isArray(context.issues)
      || !isDeepStrictEqual(persisted.linked_issues_detail, context.issues.map(issue => ({ context: identity, ...record(issue) })))) return false
  }
  if (tool.input.op !== "write_input") return true
  return Object.entries(source).every(([key, value]) => key === "evidence" && validateEvidenceReference(value)
    ? value.evidence_id === record(persisted.evidence).evidence_id
    : key === "description" && record(value).source === "pr-body" && !Object.hasOwn(record(value), "text")
      ? record(persisted.description).source === "unavailable" || record(persisted.description).context === record(persisted.evidence).evidence_id
      : isDeepStrictEqual(value, persisted[key]))
}

function* evidenceLines(source: string): Generator<{ start: number; end: number; line: string }> {
  for (let start = 0; start < source.length;) {
    const newline = source.indexOf("\n", start), end = newline < 0 ? source.length : newline + 1
    yield { start, end, line: source.slice(start, newline < 0 ? end : newline) }
    start = end
  }
}

function evidenceFences(source: string, limit: number): string[] {
  const blocks: string[] = []
  let start: number | undefined, bytes = 0
  for (const row of evidenceLines(source)) {
    if (start === undefined) {
      if (/^```(?:yaml|json)[ \t]*$/.test(row.line.trim())) { start = row.end; bytes = 0 }
    } else if (row.line.trim() === "```") {
      if (blocks.length >= 64) throw new Error("evidence fenced block count exceeds 64")
      blocks.push(source.slice(start, row.start)); start = undefined
    }
    else if ((bytes += Buffer.byteLength(source.slice(row.start, row.end))) > limit) throw new Error(`evidence fenced block exceeds ${limit} bytes`)
  }
  if (start !== undefined) throw new Error("unterminated evidence fenced block")
  return blocks
}

function readCommandTokens(command: string): string[] | undefined {
  if (!command || command.length > 4_096 || /[\u0000-\u001f\u007f-\u009f]/.test(command)) return
  const tokens: string[] = []
  let token: string[] = [], quote = "", started = false, closed = false
  for (let index = 0; index < command.length; index++) {
    const char = command[index], next = command[index + 1] ?? ""
    if (quote) {
      if (char === quote) { quote = ""; closed = true }
      else {
        if (quote === '"' && (char === "`" || char === "\\" || char === "$" && /[A-Za-z0-9_({\[$@?!#*\-]/.test(next))) return
        token.push(char)
      }
    } else if (char === " ") {
      if (started) tokens.push(token.join(""))
      token = []; started = false; closed = false
    } else if (char === "'" || char === '"') {
      if (started) return
      quote = char; started = true
    } else {
      if (closed || /[;&|<>`\\(){}!]/.test(char) || char === "$" && /[A-Za-z0-9_({\[$@?!#*\-]/.test(next)) return
      token.push(char); started = true
    }
  }
  if (quote) return
  if (started) tokens.push(token.join(""))
  return tokens
}

function readGitShape(args: string[]): boolean {
  let index = 0
  while (index < args.length) {
    if (["--no-pager", "--no-optional-locks", "--literal-pathspecs", "--no-replace-objects"].includes(args[index])) index++
    else if (args[index] === "-C" && args[index + 1] && !args[index + 1].startsWith("-")) index += 2
    else break
  }
  const verb = args[index++], rest = args.slice(index)
  if (verb === "remote") return !rest.length || rest.length === 1 && ["-v", "--verbose"].includes(rest[0])
    || rest[0] === "get-url" && rest.length >= 2 && rest.slice(1, -1).every(value => ["--push", "--all"].includes(value)) && !rest.at(-1)!.startsWith("-")
  if (verb === "branch") return !rest.length || rest.length === 1 && ["--show-current", "--list", "-a", "--all", "-r", "--remotes"].includes(rest[0])
    || rest[0] === "--list" && rest.slice(1).every(value => !value.startsWith("-"))
  if (!["show", "log", "diff", "blame", "merge-base", "cat-file", "ls-files", "status", "rev-parse", "rev-list", "ls-tree", "diff-tree", "grep"].includes(verb)) return false
  const switches = new Set("-p -s -z -l -u -t -e -r -a -v -b --oneline --stat --numstat --name-only --name-status --raw --summary --shortstat --check --exit-code --quiet --cached --staged --no-ext-diff --no-textconv --binary --full-index --no-color --decorate --no-decorate --all --first-parent --no-merges --merges --reverse --topo-order --date-order --parents --children --root --boundary --follow --no-renames --porcelain --short --stage --unmerged --modified --deleted --others --exclude-standard --resolve-undo --debug --deduplicate --full-name --full-tree --long --abbrev-commit --no-abbrev-commit --line-porcelain --incremental --is-ancestor --fork-point --all-match --fixed-strings --extended-regexp --regexp-ignore-case --no-index --batch --batch-check --verify --show-toplevel --git-common-dir --show-prefix --is-inside-work-tree".split(" "))
  const values = new Set("-n -U -L -S -G --format --pretty --date --since --until --after --before --author --committer --grep --max-count --skip --abbrev --diff-filter --src-prefix --dst-prefix --line-prefix --encoding --stat-width --stat-name-width --stat-count --word-diff --word-diff-regex --color --unified --inter-hunk-context --exclude --exclude-from".split(" "))
  for (let at = 0; at < rest.length; at++) {
    const arg = rest[at]
    if (arg === "--") return true
    if (!arg.startsWith("-") || arg === "-") continue
    if (switches.has(arg) || /^-\d+$/.test(arg) || /^--porcelain=(?:v?[12])$/.test(arg)) continue
    const equal = arg.indexOf("="), name = equal < 0 ? arg : arg.slice(0, equal)
    if (!values.has(name)) return false
    const value = equal < 0 ? rest[++at] : arg.slice(equal + 1)
    if (!value || value.startsWith("-") || ["--format", "--pretty"].includes(name) && /%G|%\(/.test(value)) return false
  }
  return true
}

function readGithubShape(args: string[]): boolean {
  const [command, subcommand, ...rest] = args
  if (command === "auth") return args.length === 2 && subcommand === "status"
  if (command === "api") {
    let endpoint = ""
    for (let index = 1; index < args.length; index++) {
      const arg = args[index]
      if (["--method", "-X"].includes(arg)) { if (args[++index] !== "GET") return false }
      else if (["--method=GET", "-XGET", "--paginate", "--slurp"].includes(arg)) continue
      else if (["--header", "-H"].includes(arg)) { if (!["Accept: application/vnd.github.raw+json", "Accept:application/vnd.github+json", "Accept: application/vnd.github+json"].includes(args[++index])) return false }
      else if (["--jq", "-q"].includes(arg)) { if (![".login", ".headRefOid", ".nameWithOwner", ".number"].includes(args[++index])) return false }
      else if (arg.startsWith("-") || endpoint || !/^[A-Za-z0-9_./?%&=+-]+$/.test(arg)) return false
      else endpoint = arg
    }
    return endpoint === "user" || /^repos\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/(?:pulls|issues|commits|contents|compare|git\/ref\/heads)\//.test(endpoint)
  }
  const verbs: Record<string, readonly string[]> = { pr: ["view", "diff", "checks", "list"], repo: ["view"] }
  if (!Object.hasOwn(verbs, command) || !verbs[command].includes(subcommand)) return false
  const switches = new Set(["--comments", "--log", "--log-failed", "--exit-status", "--name-only", "--patch", "--conflict-status"])
  const values = new Set(["--repo", "-R", "--json", "--head", "--base", "--state", "--limit", "-L", "--author", "--assignee", "--label", "--search", "--branch", "--workflow", "--job", "--color"])
  const positional: string[] = [], repository = (value: string) => /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value)
    || /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/?$/.test(value)
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]
    if (!arg.startsWith("-")) { positional.push(arg); continue }
    if (switches.has(arg)) continue
    if (arg === "--jq" || arg === "-q") { if (![".login", ".headRefOid", ".nameWithOwner", ".number"].includes(rest[++index])) return false }
    else if (values.has(arg)) {
      const value = rest[++index]
      if (!value || value.startsWith("-") || ["--repo", "-R"].includes(arg) && !repository(value)
        || arg === "--json" && !/^[A-Za-z][A-Za-z0-9,]*$/.test(value)) return false
    }
    else return false
  }
  if (command === "search") return positional.length > 0
  if (["list", "status"].includes(subcommand)) return command === "repo" ? positional.length <= 1 && positional.every(value => /^[A-Za-z0-9-]+$/.test(value)) : !positional.length
  if (positional.length > 1) return false
  return positional.every(value => command === "repo" ? repository(value) : command === "run" ? /^[1-9][0-9]*$/.test(value)
    : /^[A-Za-z0-9._/-]+$/.test(value) || /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/(?:pull|issues)\/[1-9][0-9]*\/?$/.test(value))
}

function readUtilityShape(tokens: string[]): boolean {
  const [verb, ...args] = tokens
  if (verb === "pwd") return args.every(arg => ["-L", "-P", "--help", "--version"].includes(arg))
  if (!["ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "date", "shasum"].includes(verb)) return false
  const switches: Record<string, string[]> = {
    ls: ["--help", "--version"], cat: ["--help", "--version"], head: ["--help", "--version"],
    tail: ["--help", "--version", "-f", "-F", "--retry"], wc: ["--help", "--version"],
    grep: ["--help", "--version", "--line-buffered", "--null", "-Z", "--mmap"],
    rg: ["--help", "--version", "--no-config", "--json", "--pcre2", "-P", "--stats", "--count-matches", "--no-line-number"],
    find: ["--help", "--version", "-empty", "-readable", "-writable", "-executable", "-depth", "-follow", "-xdev", "-mount", "-noleaf", "-quit", "-true", "-false"],
    date: ["--help", "--version", "--utc", "--universal", "-R"],
    shasum: ["--help", "--version", "-b", "--binary", "-t", "--text", "-p", "--portable", "-c", "--check", "--tag", "--status", "--strict", "--warn", "-w"],
  }
  const values: Record<string, string[]> = {
    ls: ["--color", "--format", "--sort", "--time", "--quoting-style", "--width", "--tabsize"], tail: ["--pid", "--sleep-interval", "-s", "--follow"],
    wc: ["--files0-from"], grep: ["--include", "--exclude", "--exclude-dir", "--label", "--binary-files", "--devices", "--directories"],
    rg: ["--color", "--colors", "--glob", "-g", "--iglob", "--type", "-t", "--type-not", "-T", "--type-add", "--type-clear", "--engine", "--sort", "--sortr", "--replace", "-r", "--file", "-f"],
    find: ["-regex", "-iregex", "-regextype", "-user", "-group", "-uid", "-gid", "-perm", "-newer", "-anewer", "-cnewer", "-samefile", "-lname", "-ilname", "-links", "-inum", "-fstype", "-printf"],
    date: ["--date", "--reference", "-r"], shasum: ["-a", "--algorithm"],
  }
  const kept: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--" && verb !== "find") { kept.push(...args.slice(index)); break }
    if (switches[verb].includes(arg)) continue
    const equal = arg.indexOf("="), name = equal < 0 ? arg : arg.slice(0, equal)
    if (values[verb]?.includes(name)) {
      const value = equal < 0 ? args[++index] : arg.slice(equal + 1)
      if (!value || value.startsWith("-")) return false
    } else kept.push(arg)
  }
  if (verb === "shasum") return kept.every(arg => !arg.startsWith("-") || arg === "-")
  const scrubbed = kept.map(arg => arg.replace(/[^A-Za-z0-9._/#:=,+%\-]/g, "x"))
  return isReaderShellCommand([verb, ...(verb === "rg" ? ["--no-config"] : []), ...scrubbed].join(" "), "repository")
}

/** A closed read-shape projection precedes profile/workdir checks; mutations, execution and unknown forms stay unexpected, including blocked attempts. */
export function expectedProfileDenial(tool: Tool, agent: string, fixture: string, workspaces: string[] | Set<string> = []): boolean {
  const reason = diagnostic(tool) ?? ""
  if (!shell(tool) || tool.state.status !== "error" || reason.length > 4_096 || !denied(reason) || text(tool.input.command).length > 4_096) return false
  const profile = shellProfileOf(agent)
  if (!profile) return false
  const command = text(tool.input.command), workdir = tool.input.workdir ?? tool.input.cwd
  const tokens = readCommandTokens(command)
  if (!tokens || !(tokens[0] === "git" ? readGitShape(tokens.slice(1)) : tokens[0] === "gh" ? readGithubShape(tokens.slice(1)) : readUtilityShape(tokens))) return false
  if (workdir !== undefined && (typeof workdir !== "string" || !workdir)) return false
  let root: string, where: string, snapshot = false, checked = 0
  try {
    root = canonicalLocator(fixture); where = canonicalLocator(typeof workdir === "string" ? workdir : root, root)
    for (const path of workspaces) {
      if (++checked > 64) return false
      if (path && sameLocator(path, where, root)) { snapshot = true; break }
    }
  } catch { return false }
  const foreign = where !== root && !snapshot
  if (foreign) return true
  return !evaluateShellProfile(profile, command, snapshot ? "snapshot" : "repository")
}

function capturedDocument(root: string, head: string): RecordValue {
  const path = join(root, head, "REVIEW_DOCUMENT.md")
  if (!existsSync(path)) return {}
  const blocks = evidenceFences(evidenceRead(path), EVIDENCE_FILE_MAX_BYTES)
  return blocks.length ? record(record(evidenceYaml(blocks[0])).REVIEW_DOCUMENT) : {}
}

const detectorAgent = (agent: string) => ["pr-code-reviewer", "security-reviewer"].includes(agent)
const callTime = (tool: Tool, end: boolean): number | undefined => {
  const time = tool.time ?? record(tool.state.time), value = end ? time.completed ?? time.end : time.ran ?? time.start ?? time.created
  const number = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN
  return Number.isFinite(number) ? number : undefined
}

type EvidenceOutput = { output: RecordValue; visible: Tool }

function childEvidenceOutputs(input: Inputs, children: ChildSession[]): Map<Tool, EvidenceOutput> {
  const outputs = new Map<Tool, EvidenceOutput>(), spills = new Map<string, { output: RecordValue; bytes: string }>()
  for (const child of children) {
    const reads = new Map<string, Tool[]>()
    for (let index = child.tools.length - 1; index >= 0; index--) {
      const tool = child.tools[index], metadata = record(tool.state.metadata)
      if (tool.state.status !== "completed") continue
      if (tool.name === "read") {
        const path = canonicalLocator(text(tool.input.path ?? tool.input.filePath), input.fixture)
        reads.set(path, [...(reads.get(path) ?? []), tool])
      }
      if (tool.name !== "corvus_review_pr" || !["inventory", "evidence"].includes(text(tool.input.op))) continue
      const spill = relocationPath(input, tool)
      if (!spill) { if (metadata.truncated !== true) outputs.set(tool, { output: tool.output, visible: tool }); continue }
      if (!spills.has(spill)) {
        const bytes = evidenceRead(spill)
        spills.set(spill, { bytes, output: evidenceJson(bytes) })
      }
      const produced = spills.get(spill)!
      const ownRead = reads.get(spill)?.find(read => decodedVisible(text(read.state.output)).some(value => value.includes(produced.bytes)
        || (() => { try { return isDeepStrictEqual(evidenceJson(value), produced.output) } catch { return false } })()))
      if (ownRead) outputs.set(tool, { output: produced.output, visible: ownRead })
    }
  }
  return outputs
}

type DeliveredRequest = { child: ChildSession; unit: string; capture: string; coordinates: string[]; outputs: RecordValue[]; completedAt: number; untimed: boolean }

function completedDispatches(parent: Tool[]): Map<string, number> {
  const indexes = new Map<string, number>()
  for (const tool of parent) if (["task", "subagent"].includes(tool.name) && childResult(tool).status === "completed") {
    const id = childResult(tool).sessionID
    if (!indexes.has(id)) indexes.set(id, tool.index)
  }
  return indexes
}

function beforeSettlement(request: DeliveredRequest, settlement: Tool, dispatches: Map<string, number>): boolean {
  const start = callTime(settlement, false)
  if (start !== undefined && request.completedAt > start) return false
  return start !== undefined && !request.untimed || (dispatches.get(request.child.id) ?? Infinity) < settlement.index
}

/** Own labelled calls and complete spill reads are checked before settlement; missing pages never pool across sessions. */
export function deliveredEvidence(input: Inputs, children: ChildSession[], settlement?: Tool, parent: Tool[] = [], outputs = childEvidenceOutputs(input, children)): DeliveredRequest[] {
  const requests = new Map<string, { request: DeliveredRequest; pages: number; seen: Map<number, RecordValue>; invalid: boolean }>()
  const firstLabels = new Map(children.map(child => [child.id, child.tools.find(tool => tool.name === "corvus_review_pr" && tool.input.op === "evidence"
    && tool.input.resolve_only !== true && text(tool.input.unit) && tool.state.status === "completed"
    && (tool.output.ok === true || record(tool.state.metadata).truncated === true))?.input.unit]))
  for (const child of children.filter(child => detectorAgent(child.agent))) for (const tool of child.tools) {
    if (tool.name !== "corvus_review_pr" || tool.input.op !== "evidence" || tool.input.resolve_only === true || !text(tool.input.unit)
      || tool.input.unit !== firstLabels.get(child.id)
      || !Array.isArray(tool.input.coordinates) || !tool.input.coordinates.every(value => typeof value === "string")) continue
    const delivered = outputs.get(tool), output = delivered?.output
    if (!output || output.ok !== true || output.capture !== tool.input.capture) continue
    const key = JSON.stringify([child.id, tool.input.unit, tool.input.capture, tool.input.coordinates])
    const entry = requests.get(key) ?? { request: { child, unit: text(tool.input.unit), capture: text(tool.input.capture), coordinates: tool.input.coordinates as string[], outputs: [], completedAt: -Infinity, untimed: false },
      pages: Number(output.pages), seen: new Map<number, RecordValue>(), invalid: false }
    const page = Number(output.page), pages = Number(output.pages)
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(pages) || pages < 1 || pages > EVIDENCE_WORK_MAX || page < 1 || page > pages
      || pages !== entry.pages || output.complete !== (page === pages) || tool.input.page !== undefined && tool.input.page !== page) entry.invalid = true
    if (!entry.seen.has(page)) {
      entry.seen.set(page, output)
      for (const call of [tool, delivered!.visible]) {
        const time = callTime(call, true)
        if (time === undefined) entry.request.untimed = true
        else entry.request.completedAt = Math.max(entry.request.completedAt, time)
      }
    }
    requests.set(key, entry)
  }
  const dispatches = completedDispatches(parent)
  return [...requests.values()].flatMap(entry => !entry.invalid && entry.seen.size === entry.pages && (!settlement || beforeSettlement(entry.request, settlement, dispatches))
    ? [{ ...entry.request, outputs: [...entry.seen.values()] }] : [])
}

type CoverageControls = { planned: string[]; full: boolean; declaredGaps: unknown[]; captures: string[]; degraded: boolean; reviewRoot?: string }

const logicalUnit = (label: string) => label.replace(/#[1-9][0-9]*$/, "")
const dispatchNumber = (label: string) => BigInt(/#([1-9][0-9]*)$/.exec(label)?.[1] ?? 1)
const plannedUnit = (label: string) => logicalUnit(label).split("/").slice(0, 2).join("/")
type DetectorDispatch = { session: string; agent: string; tool: Tool }
type CoverageResult = Omit<CoverageSuccess, "complete" | "details_complete" | "settled"> & { complete?: boolean; details_complete?: boolean; settled?: boolean }
const detailsComplete = (output: CoverageResult) => output.details_complete ?? output.complete
const labelledEvidence = (child: ChildSession) => child.tools.filter(tool => tool.name === "corvus_review_pr" && tool.input.op === "evidence"
  && tool.input.resolve_only !== true && text(tool.input.unit) && tool.state.status === "completed"
  && (tool.output.ok === true || record(tool.state.metadata).truncated === true))

/** Structured dispatch results identify children before scoring; continuations retain an existing session binding, never infer one from prompt text. */
export function detectorDispatchRoster(parent: Tool[], children: ChildSession[]) {
  const errors: string[] = [], entries: DetectorDispatch[] = [], sessions = new Map<string, DetectorDispatch>()
  for (const tool of parent) {
    const agent = text(tool.input.agent ?? tool.input.subagent_type)
    if (!["task", "subagent"].includes(tool.name) || !detectorAgent(agent)) continue
    const result = childResult({ ...tool, input: {} }), continuation = text(tool.input.sessionID ?? tool.input.task_id)
    if (continuation) {
      const prior = sessions.get(continuation)
      if (!prior || prior.agent !== agent || result.sessionID && result.sessionID !== continuation) errors.push(`detector continuation ${publicIdentifier(tool.callID)}: existing child binding not established`)
      continue
    }
    const session = result.sessionID
    if (!session) {
      if (tool.state.status !== "error" && !["error", "cancelled"].includes(result.status)) errors.push(`detector dispatch ${publicIdentifier(tool.callID)}: structured child session missing`)
      continue
    }
    const prior = sessions.get(session)
    if (prior && prior.agent !== agent) errors.push(`detector dispatch ${publicIdentifier(tool.callID)}: child reused with a different agent`)
    if (!prior) { const entry = { session, agent, tool }; entries.push(entry); sessions.set(session, entry) }
  }
  return { entries, sessions, errors }
}

function savedCoveragePlan(input: Inputs, root?: string): Set<string> | undefined {
  try {
    const path = join(root ?? resolve(input.fixture, reviewRoot(input)), input.head, "unit-plan.yaml")
    const value = record(evidenceYaml(evidenceRead(path, REVIEW_INPUT_MAX_BYTES)))
    if (Object.keys(value).length !== 1 || !isUnitPlan(value.unit_plan)) return
    return new Set(value.unit_plan.map(tuple => `${tuple[0]}/${tuple[1]}`))
  } catch { return }
}

/** Page-one stored settlements bind dispatches and prior own-session visibility; the last run summary owns capture coverage, while disclosed gaps never become complete. */
export function checkCoverageEvidence(input: Inputs, parent: Tool[], children: ChildSession[], controls: CoverageControls, evidenceError = ""): Row[] {
  const roster = detectorDispatchRoster(parent, children), errors = [...(evidenceError ? [evidenceError] : []), ...roster.errors], gaps: string[] = []
  type Settlement = { tool: Tool; args: CoverageInput; output: CoverageResult; errors: string[] }
  const latest = new Map<string, Settlement>(), requests = new Map<string, Settlement>(), rejected: string[] = []
  let last: Settlement | undefined
  for (const tool of parent.filter(tool => tool.name === "corvus_review_pr" && tool.input.op === "coverage")) {
    if (tool.output.evidence_error) { errors.push(text(tool.output.evidence_error)); continue }
    const { op, ...args } = tool.input
    if (!completedOK(tool)) {
      const reason = text(tool.output.reason)
      rejected.push(reason.length <= 128 && /^(?:coverage-[a-z-]+|capture-unknown|invalid-input:[a-z_-]+)$/.test(reason) ? reason : "tool-refusal")
      continue
    }
    if (!validCoverageInput(args)) { errors.push("successful coverage call has invalid assignments"); continue }
    const output = tool.output as unknown as CoverageResult, key = JSON.stringify(args.units), page = args.page ?? 1
    if (page > 1) {
      const settlement = requests.get(key)
      if (!settlement) { errors.push("coverage detail page has no preceding page-one settlement"); continue }
      if (output.page !== page || page > output.pages || output.pages !== settlement.output.pages || detailsComplete(output) !== (page === output.pages)
        || output.settled === false || output.coverage_id !== settlement.output.coverage_id || !Array.isArray(output.details)
        || !["totals", "summary", "run"].every(field => isDeepStrictEqual(record(output)[field], record(settlement.output)[field]))) {
        settlement.errors.push("coverage detail page contradicts its page-one settlement")
      }
      continue
    }
    const settlement: Settlement = { tool, args, output, errors: [] }
    requests.set(key, settlement); last = settlement
    for (const assignment of args.units) latest.set(assignment.unit, settlement)
    if (output.settled !== true && !(output.settled === undefined && output.summary_complete === true && record(output.run).coverage_id)) settlement.errors.push("coverage page-one settlement marker missing")
    if (output.page !== 1 || !Number.isSafeInteger(output.pages) || output.pages < 1 || output.pages > EVIDENCE_WORK_MAX
      || detailsComplete(output) !== (output.pages === 1) || output.summary_complete !== true || !Array.isArray(output.details)
      || !/^[a-f0-9]{24}$/.test(text(output.coverage_id)) || !Array.isArray(output.summary?.units) || !Array.isArray(output.summary?.captures)) {
      settlement.errors.push("coverage page-one summary missing or inconsistent")
      continue
    }
    const units = output.summary.units, totals = output.totals
    if (!totals || units.length !== args.units.length || new Set(units.map(unit => unit.unit)).size !== units.length || totals.units !== units.length
      || totals.covered_units !== units.filter(unit => unit.status === "covered").length || totals.units_with_gaps !== units.filter(unit => unit.status === "gaps").length
      || totals.units_without_delivery !== units.filter(unit => unit.status === "no-delivery").length) settlement.errors.push("coverage summary totals mismatch")
    for (const assignment of args.units) {
      const unit = units.find(unit => unit.unit === assignment.unit), count = assignment.assigned.reduce((n, group) => n + group.coordinates.length, 0)
      if (!unit || !["covered", "gaps", "no-delivery"].includes(unit.status) || unit.assigned !== count || !nonnegative(unit.covered) || unit.covered > count
        || !nonnegative(unit.sessions) || unit.status === "covered" && unit.covered !== count || unit.status === "no-delivery" && unit.covered !== 0
        || !Array.isArray(unit.other_sessions) || !nonnegative(unit.other_sessions_omitted)) settlement.errors.push(`${assignment.unit}: coverage assignment mismatch`)
    }
  }
  const logical = new Map<string, string>()
  for (const label of latest.keys()) {
    const key = logicalUnit(label), previous = logical.get(key)
    if (!previous || dispatchNumber(label) >= dispatchNumber(previous)) logical.set(key, label)
  }
  const active = new Set([...logical.values()].flatMap(label => latest.get(label) ?? [])), delivered = new Map<string, DeliveredRequest[]>()
  for (const request of deliveredEvidence(input, children)) {
    const key = JSON.stringify([request.child.id, request.unit]), list = delivered.get(key) ?? []
    list.push(request); delivered.set(key, list)
  }
  if (!last) errors.push("no coverage settlement: detector dispatches have no successful coverage call")
  if (!logical.size) errors.push("no dispatched or settled detector units")
  let coveredUnits = 0
  const childrenById = new Map(children.map(child => [child.id, child])), named = new Set<string>(), coveredPlan = new Set<string>()
  const dispatchIndexes = completedDispatches(parent)
  for (const [key, label] of logical) {
    const settlement = latest.get(label)!
    const assignment = settlement.args.units.find(unit => unit.unit === label)!
    const unit = Array.isArray(settlement.output.summary?.units) ? settlement.output.summary.units.find(unit => unit.unit === label) : undefined
    const dispatch = assignment.session ? roster.sessions.get(assignment.session) : undefined
    const child = assignment.session ? childrenById.get(assignment.session) : undefined
    let binding = true
    if (!assignment.session) {
      if (unit?.status !== "no-delivery") errors.push(`${label}: session not named in the settlement call`)
      binding = false
    } else {
      named.add(assignment.session)
      if (!child || child.parentID !== settlement.tool.parentID) { errors.push(`${label}: session is not a child of the orchestrator`); binding = false }
      if (!dispatch) { errors.push(`${label}: session was not created by a detector dispatch`); binding = false }
      if (dispatch && child && child.agent !== dispatch.agent) { errors.push(`${label}: detector dispatch agent differs from child's stored agent`); binding = false }
      if (child && labelledEvidence(child).some(tool => tool.input.unit !== label)) { errors.push(`${label}: child read under a different label than the one settled`); binding = false }
    }
    if (!unit || unit.status !== "covered") {
      gaps.push(`${label}: ${unit?.status ?? "status unavailable"}; ${JSON.stringify(unit?.gaps ?? {})}`)
      continue
    }
    const selected = new Set<string>()
    if (dispatch) for (const request of delivered.get(JSON.stringify([dispatch.session, label])) ?? []) if (beforeSettlement(request, settlement.tool, dispatchIndexes)) {
      for (const coordinate of request.coordinates) selected.add(JSON.stringify([request.capture, coordinate]))
    }
    const corroborated = dispatch && dispatch.tool.index < settlement.tool.index
      && assignment.assigned.every(group => group.coordinates.every(coordinate => selected.has(JSON.stringify([group.capture, coordinate]))))
    if (binding && !corroborated) errors.push(`${label}: covered result lacks one child's own complete labelled evidence pages before coverage settlement; incomplete, invisible or late pages`)
    else if (binding) { coveredUnits++; coveredPlan.add(plannedUnit(label)) }
  }
  const plan = savedCoveragePlan(input, controls.reviewRoot), plannedGaps = plan ? [...plan].filter(unit => !coveredPlan.has(unit)) : []
  for (const unit of plannedGaps) gaps.push(`${unit}: planned unit has no covered settlement`)
  let silentChildren = 0
  for (const dispatch of roster.entries) {
    if (named.has(dispatch.session)) continue
    const child = childrenById.get(dispatch.session), labels = new Set(child ? labelledEvidence(child).map(tool => text(tool.input.unit)) : [])
    if (!child || child.parentID !== dispatch.tool.parentID) { errors.push(`${publicIdentifier(dispatch.session)}: session is not a child of the orchestrator`); continue }
    if (child.agent !== dispatch.agent) { errors.push(`${publicIdentifier(dispatch.session)}: detector dispatch agent differs from child's stored agent`); continue }
    if (!labels.size) {
      silentChildren++
      if (plannedGaps.length) gaps.push(`${publicIdentifier(child.id)}: silent child; unsettled planned units=${plannedGaps.join(", ")}`)
    } else for (const label of labels) {
      const current = logical.get(logicalUnit(label))
      if (!current || dispatchNumber(current) <= dispatchNumber(label)) errors.push(`${publicIdentifier(child.id)}: labelled reads under ${label} have no current settlement and are not superseded`)
    }
  }
  for (const settlement of active) errors.push(...settlement.errors)
  const run = record(last?.output.run), runCaptures = Array.isArray(run.captures) ? run.captures.map(record) : [], totals = record(run.totals)
  if (!last || !/^[a-f0-9]{24}$/.test(text(run.coverage_id)) || !Array.isArray(run.captures) || !runCaptures.length
    || ![totals.units, totals.covered_units, totals.units_with_gaps, totals.units_without_delivery].every(nonnegative)
    || Number(totals.units) < latest.size || totals.units !== Number(totals.covered_units) + Number(totals.units_with_gaps) + Number(totals.units_without_delivery)) errors.push("whole-run coverage summary missing or invalid")
  const captures = new Set<string>()
  for (const capture of runCaptures) {
    const id = text(capture.capture), view = text(capture.view), reasons = record(capture.uncovered_by_reason)
    if (!id || captures.has(id) || !["primary", "staged"].includes(view) || !["git-objects", "api-bracketed"].includes(text(capture.source))
      || ![capture.reviewable_files, capture.hunks, capture.covered_hunks, capture.uncovered_hunks, capture.uncovered_records].every(nonnegative)
      || Number(capture.covered_hunks) + Number(capture.uncovered_hunks) !== capture.hunks || capture.limitation !== (capture.source === "api-bracketed" ? "api-bracketed" : null)
      || !["not-covered", "base-side-uncovered", "head-side-uncovered", "unavailable", "limitation"].every(reason => nonnegative(reasons[reason]))) errors.push("invalid whole-run capture counts")
    captures.add(id)
    if (capture.uncovered_hunks || capture.uncovered_records || capture.source === "api-bracketed" || capture.limitation
      || Object.values(reasons).some(value => Number(value) > 0)) gaps.push(`${view} view: uncovered hunks=${capture.uncovered_hunks}; records=${capture.uncovered_records}; `
        + Object.entries(reasons).filter(([, count]) => Number(count) > 0).map(([reason]) => reason).join(", "))
  }
  for (const id of controls.captures) if (!captures.has(id)) errors.push("captured view missing from whole-run summary")
  for (const label of logical.values()) for (const group of latest.get(label)?.args.units.find(unit => unit.unit === label)?.assigned ?? []) {
    if (!captures.has(group.capture)) errors.push("assigned capture missing from whole-run summary")
  }
  if (controls.degraded) gaps.push("limitation: degraded capture")
  const partialDisclosed = !controls.full
  const superseded = latest.size - logical.size
  const unplanned = plan ? [...logical.values()].filter(label => !plan.has(plannedUnit(label))) : []
  const accounting = [plan ? "" : "saved unit plan unavailable", ...unplanned.map(label => `${label}: settled unit not in the saved plan`), silentChildren ? `silent unnamed children=${silentChildren}` : ""].filter(Boolean).join("; ")
  const detail = `coverage_id=${text(run.coverage_id) || "unavailable"}; units=${logical.size}; covered units=${coveredUnits}; planned units=${plan?.size ?? "unavailable"}; superseded labels=${superseded}; silent children=${silentChildren}; settlements=${active.size}; rejected calls=${rejected.length}`
  const evidenceOK = errors.length === 0
  const publicDetail = `${detail}; errors=${errors.length}; gaps=${gaps.length}`
    + (!last ? "; no coverage settlement: detector dispatches have no successful coverage call" : "")
    + (gaps.length && partialDisclosed ? "; coverage incomplete (disclosed by tool record)" : "")
  const rejectedDetail = `${rejected.length} calls settled nothing; ${[...new Set(rejected)].join(", ")}`
  return [{ check: "child tool evidence", ok: evidenceOK, code: 5, publicDetail,
    detail: [detail, ...new Set(errors)].join("; ") },
    { check: "evidence coverage", ok: evidenceOK && (!gaps.length || partialDisclosed), code: 5, detail: [detail,
      gaps.length && partialDisclosed ? "coverage incomplete (disclosed by tool record)" : "", ...new Set(errors), ...gaps].filter(Boolean).join("; "), publicDetail },
    { check: "dispatched units covered", ok: evidenceOK && !gaps.length && coveredUnits === logical.size && logical.size > 0, code: 5,
      detail: [detail, ...new Set(errors), ...gaps].join("; "), publicDetail: [publicDetail, ...new Set(errors), ...gaps].join("; ") },
    ...(rejected.length ? [{ ...information("coverage rejected calls", rejectedDetail), publicDetail: rejectedDetail }] : []),
    ...(accounting ? [{ ...information("coverage accounting", accounting), publicDetail: accounting }] : [])]
}

/** Frozen identity, persisted bytes and each settled child's own pages are read after shutdown; missing or contradictory proof fails closed, with gaps never promoting coverage.
 * Byte/node and work budgets precede parsing or Cartesian reads; exhaustion fails evidence rows without a mode bypass. */
export function checkCapturedEvidence(input: Inputs, tools: Tool[], descendants: ChildSession[], root: string, evidenceError = "", stored = tools): Row[] {
  try {
    input = { ...input, fixture: canonicalLocator(input.fixture) }; root = canonicalReviewRoot(root, input.fixture)
    const budget = { nodes: EVIDENCE_VALUE_MAX_NODES, characters: EVIDENCE_FILE_MAX_BYTES * 4 }
    for (const tool of [...tools, ...descendants.flatMap(child => child.tools)]) {
      evidenceValueLimit(tool.input, budget); evidenceValueLimit(tool.output, budget)
    }
    const result = auditCapturedEvidence(input, tools, descendants, root, evidenceError, stored)
    const outputs = childEvidenceOutputs(input, descendants), sessions: string[] = []
    const producedUnion = new Set<string>(), inlineUnion = new Set<string>(), recoveredUnion = new Set<string>()
    for (const child of descendants) {
      const produced = new Set<string>(), inline = new Set<string>(), recovered = new Set<string>()
      for (const tool of child.tools) {
        if (tool.name !== "corvus_review_pr" || tool.input.op !== "evidence" || tool.input.resolve_only === true) continue
        const spill = relocationPath(input, tool), output = spill ? evidenceJson(evidenceRead(spill)) : tool.output
        if (tool.state.status !== "completed" || output.ok !== true) continue
        const visible = outputs.get(tool)
        for (const item of Array.isArray(output.items) ? output.items : []) {
          const path = text(record(item).path)
          if (!path) continue
          produced.add(path)
          if (visible) (visible.visible === tool ? inline : recovered).add(path)
        }
      }
      for (const path of inline) recovered.delete(path)
      for (const path of produced) producedUnion.add(path)
      for (const path of inline) inlineUnion.add(path)
      for (const path of recovered) recoveredUnion.add(path)
      sessions.push(`session=${publicIdentifier(child.id)}: produced=${produced.size}; inline=${inline.size}; recovered=${recovered.size}; covered=${new Set([...inline, ...recovered]).size}`)
    }
    for (const path of inlineUnion) recoveredUnion.delete(path)
    const covered = new Set([...inlineUnion, ...recoveredUnion]).size, total = Number(record(record(stored.find(tool => tool.input.op === "capture")?.output.evidence).patch).reviewable_files) || 0
    const detail = `produced by tools=${producedUnion.size}; model-visible inline=${inlineUnion.size}; recovered by a later read=${recoveredUnion.size}; covered=${covered}/${total}; descendant union=${covered}/${total}; gap=${result[0].ok ? "none" : "coverage evidence invalid"}; ${sessions.join("; ")}`
    result[0].detail += `; ${detail}`
    result[0].publicDetail = `${publicCause("child tool evidence", result[0].ok ? "established" : "requirements not satisfied")}; ${result[0].publicDetail}; ${detail}`
    return result
  } catch (error) {
    const detail = error instanceof Error ? error.message : "evidence audit unavailable"
    return ["child tool evidence", "review inventories", "evidence identity", "evidence coverage", "dispatched units covered"].map(check => ({ check, ok: false, code: 5, detail }))
  }
}

function auditCapturedEvidence(input: Inputs, tools: Tool[], descendants: ChildSession[], root: string, evidenceError: string, stored: Tool[]): Row[] {
  let remaining = EVIDENCE_WORK_MAX
  const spend = (amount: number) => {
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > remaining) throw new Error(`evidence audit exceeds ${EVIDENCE_WORK_MAX} work units`)
    remaining -= amount
  }
  const errors: string[] = evidenceError ? [evidenceError] : [], inventoryErrors: string[] = [], identityErrors: string[] = []
  const document = capturedDocument(root, input.head), context = record(document.review_context)
  const declaredGaps = Array.isArray(context.coverage_gaps) ? context.coverage_gaps : []
  const full = record(document.synthesis_controls).coverage_complete === true || record(context.coverage).full === true || document.reviewability === "complete"

  let persisted: RecordValue = {}
  const captures = tools.filter(tool => tool.name === "corvus_review_pr" && tool.input.op === "capture")
  const inputPresent = existsSync(join(root, "review-input.json"))
  try { persisted = evidenceJson(evidenceRead(join(root, "review-input.json"), REVIEW_INPUT_MAX_BYTES)) } catch (error) {
    if (inputPresent) identityErrors.push(error instanceof Error ? `persisted identity unreadable: ${error.message}` : "persisted identity unreadable")
    else persisted = { evidence: captures[0]?.output.evidence }
  }
  if (captures.length !== 1) identityErrors.push(`expected one capture, observed ${captures.length}`)
  const captured = captures[0], identity = record(persisted.evidence), valid = validateEvidenceIdentity(identity)
  const unavailable = typeof identity.unavailable === "string"
  if (valid.ok) {
    const { evidence_id, ...fields } = valid.identity
    if (evidenceIdOf(fields) !== evidence_id || identity.code_head !== input.head || identity.mode !== (input.intake === "local" ? "local" : "pr")
      || identity.name !== input.repo || (input.intake !== "local" && (identity.owner !== input.owner || identity.pr !== Number(input.pr)))
      || !captured || !isDeepStrictEqual(captured.output.evidence, identity) || captured.output.evidence_id !== identity.evidence_id) identityErrors.push("identity, capture or invocation mismatch")
    if (input.intake !== "local" && (captured?.input.head_sha !== identity.observed_head || captured?.input.base_sha !== identity.requested_base
      || recordedBase(input) !== identity.requested_base)) identityErrors.push("capture requested revisions disagree with the admitted base/head")
    const decisions = tools.filter(tool => tool.name === "corvus_review_verdict" && (tool.input.code_head ?? tool.input.headSha) !== undefined || tool.name === "corvus_review_post")
    if (decisions.some(tool => (tool.input.code_head ?? tool.input.headSha ?? tool.input.headSha) !== identity.code_head)) identityErrors.push("post/verdict reviewed head differs from evidence")
    if (identity.merge_base_source === "api-compare" && !/uniqueness[- ]unverified|uniqueness (?:is |was )?unverified/i.test(JSON.stringify(captured.output.gaps))) identityErrors.push("API-selected merge base uniqueness is not disclosed")
  } else if (!unavailable || !auditPersistedReviewInput(JSON.stringify(persisted)).ok || !isDeepStrictEqual(captured?.output.evidence, identity)) identityErrors.push("invalid persisted evidence identity")
  const primary = valid.ok && "id" in valid.identity.patch ? valid.identity.patch.id : null
  const staged = text(captured?.output.staged_capture) || null
  const degraded = !valid.ok || "unavailable" in valid.identity.patch || valid.identity.patch.source === "api-bracketed"
  const detectors = descendants.filter(child => ["pr-code-reviewer", "security-reviewer"].includes(child.agent))
  for (const child of descendants.filter(child => shellProfileOf(child.agent) === "evidence-reader")) for (const tool of child.tools) {
    if (tool.name !== "corvus_review_pr" || !["files", "diff"].includes(text(tool.input.op))) continue
    const files = Array.isArray(tool.output.files) ? tool.output.files : []
    if (tool.input.include_corvus === true || files.some(file => text(typeof file === "string" ? file : record(file).filename).startsWith(".corvus/"))
      || /(?:^|\n)diff --git (?:"?a\/\.corvus\/|\S+ "?b\/\.corvus\/)/.test(text(tool.output.text))) inventoryErrors.push(`${child.id}: review-state paths in legacy evidence`)
  }
  if (!detectors.length) errors.push("zero executed detector units")
  const inventories = new Map<string, RecordValue[]>()
  const outputs = childEvidenceOutputs(input, detectors), requests = deliveredEvidence(input, detectors, undefined, [], outputs)
  const views = new Map<string, { assigned: Set<string>; outputs: RecordValue[] }>()
  for (const request of requests) {
    const key = JSON.stringify([request.child.id, request.capture]), view = views.get(key) ?? { assigned: new Set<string>(), outputs: [] }
    for (const coordinate of request.coordinates) view.assigned.add(coordinate)
    view.outputs.push(...request.outputs); views.set(key, view)
  }
  for (const child of detectors) {
    const inventoryCalls = new Map<string, Tool[]>()
    for (const tool of child.tools) if (tool.name === "corvus_review_pr" && tool.input.op === "inventory") {
      const id = text(tool.input.capture), calls = inventoryCalls.get(id) ?? []
      calls.push(tool); inventoryCalls.set(id, calls)
    }
    for (const [id, calls] of inventoryCalls) {
      const selected = views.get(JSON.stringify([child.id, id]))
      const key = `${child.id}:${id}`, view = { id, view: id === primary ? "primary" : "staged", assigned: [...(selected?.assigned ?? [])] }
      const childInventories: RecordValue[] = [], byCursor = new Map<unknown, Tool>(calls.map(tool => [tool.input.cursor ?? null, tool]))
      let cursor: unknown = null
      const seen = new Set<unknown>()
      while (!seen.has(cursor)) {
        seen.add(cursor)
        const call = byCursor.get(cursor), output = call && outputs.get(call)?.output
        if (!output || output.ok !== true || output.capture !== id) { inventoryErrors.push(`${key}: inventory chain incomplete`); break }
        childInventories.push(output)
        if (output.complete === true) break
        cursor = output.next
      }
      if (childInventories.at(-1)?.complete !== true) inventoryErrors.push(`${key}: inventory chain incomplete`)
      const pageOutputs = selected?.outputs ?? []
      const files = childInventories.flatMap(output => Array.isArray(output.files) ? output.files.map(record) : [])
      if (view.id !== null) {
        spend(files.length)
        const prior = inventories.get(view.id)
        if (prior && !isDeepStrictEqual(prior, files)) inventoryErrors.push(`${view.id}: inventories disagree`)
        inventories.set(view.id, files)
        const totals = record(childInventories[0]?.totals), reviewable = files.filter(file => file.excluded === undefined)
        if (files.length !== totals.files || reviewable.length !== totals.reviewable_files || new Set(files.map(file => file.path)).size !== files.length
          || reviewable.reduce((n, file) => n + Number(file.hunks), 0) !== totals.hunks
          || files.some(file => typeof file.path !== "string" || file.excluded !== undefined && !text(file.excluded).trim()
            || text(file.path).startsWith(".corvus/") && file.excluded === undefined)
          || childInventories.some(output => !isDeepStrictEqual(output.totals, totals))) inventoryErrors.push(`${view.id}: inventory counts or exclusions disagree`)
        if (view.view === "primary" && valid.ok && "id" in valid.identity.patch && !["files", "reviewable_files", "hunks", "bytes"].every(field => totals[field] === record(identity.patch)[field])) inventoryErrors.push("primary inventory differs from identity")
        if (input.intake !== "local" && view.view === "primary") {
          try {
            const layout = new Set(fixtureInventory(input)), paths = new Set(files.map(file => file.path))
            if (!degraded && (paths.size !== layout.size || [...paths].some(path => !layout.has(text(path))))) inventoryErrors.push("capture/layout inventory mismatch")
          } catch { inventoryErrors.push("layout inventory unavailable") }
        }
        const allItems = pageOutputs.flatMap(output => Array.isArray(output.items) ? output.items.map(record) : [])
        const byPath = new Map<unknown, RecordValue[]>(), byCoordinate = new Map<unknown, RecordValue[]>(), hunkText = new Set<string>(), fileRecords = new Map(files.map(file => [file.path, file]))
        for (const item of allItems) {
          const path = byPath.get(item.path) ?? [], coordinate = byCoordinate.get(item.coordinate) ?? []
          path.push(item); byPath.set(item.path, path); coordinate.push(item); byCoordinate.set(item.coordinate, coordinate)
          if (typeof item.text === "string" || item.unavailable !== undefined) hunkText.add(JSON.stringify([item.coordinate, item.path, item.hunk]))
        }
        const manifest: CaptureFileRecord[] = files.map(file => ({ path: text(file.path), status: text(file.status), kind: file.kind as CaptureFileRecord["kind"],
          ...(file.excluded === undefined ? {} : { excluded: text(file.excluded) }), ...(file.unavailable === undefined ? {} : { unavailable: text(file.unavailable) }),
          hunks: [...new Map((byPath.get(file.path) ?? []).filter(item => nonnegative(item.hunk)).map(item => [Number(item.hunk), {
            n: Number(item.hunk), old_start: Number(item.old_start), old_count: Number(item.old_count), new_start: Number(item.new_start), new_count: Number(item.new_count),
          }])).values()] }))
        const manifestPaths = new Map(manifest.map(file => [file.path, file]))
        spend(view.assigned.length * (manifest.length + allItems.length + 1))
        const resolved = resolveCoordinates({ files: manifest, get: path => manifestPaths.get(path) }, view.assigned)
        for (const [index, selection] of resolved.entries()) {
          const coordinate = view.assigned[index]
          if (!selection.ok) {
            if (!pageOutputs.some(output => Array.isArray(output.errors) && output.errors.some(error => record(error).coordinate === coordinate))) errors.push(`${key}: unresolved coordinate without matching outcome`)
            continue
          }
          for (const { file, hunks } of selection.files) {
            if (file.kind !== "text" && parseCoordinate(coordinate).ok && !coordinate.endsWith("#*")) errors.push(`${key}: metadata requires whole-file coordinate`)
            const required = Number(fileRecords.get(file.path)?.hunks)
            if (coordinate.endsWith("#*") && hunks.length !== required && file.unavailable === undefined) errors.push(`${key}: missing complete hunk bodies`)
            for (const hunk of hunks) if (!hunkText.has(JSON.stringify([coordinate, file.path, hunk.n]))) errors.push(`${key}: missing hunk text`)
          }
        }
        for (const coordinate of view.assigned) {
          const parsed = parseCoordinate(coordinate)
          if (!parsed.ok || parsed.coordinate.selector.kind === "slice") continue
          const groups = new Map<string, RecordValue[]>()
          for (const item of (byCoordinate.get(coordinate) ?? []).filter(item => item.hunk !== undefined)) {
            const group = JSON.stringify([item.path, item.hunk]), parts = groups.get(group) ?? []
            parts.push(item); groups.set(group, parts)
          }
          for (const parts of groups.values()) {
            if (parts.some(item => item.unavailable !== undefined)) continue
            const indexed = new Map(parts.map(item => [item.part ?? 0, item])), unique: RecordValue[] = []
            for (let part = 0; part < indexed.size; part++) {
              const item = indexed.get(part)
              if (!item) { errors.push(`${key}: incomplete hunk body`); break }
              unique.push(item)
            }
            if (!unique.length) continue
            const body = unique.map(item => text(item.text)).join("").split("\n"), first = unique[0]
            const old = body.filter(line => line.startsWith(" ") || line.startsWith("-")).length
            const right = body.filter(line => line.startsWith(" ") || line.startsWith("+")).length
            if (!completePatch(unique.map(item => text(item.text)).join("")) || old !== first.old_count || right !== first.new_count
              || unique.some((item, index) => Number(item.part ?? 0) !== index)) errors.push(`${key}: incomplete hunk body`)
          }
        }
      }
    }
  }
  const coverage = checkCoverageEvidence(input, stored, descendants, { planned: [], full, declaredGaps, captures: [primary, staged].filter((id): id is string => id !== null), degraded, reviewRoot: root }, errors.join("; "))
  return [
    coverage[0],
    { check: "review inventories", ok: !inventoryErrors.length && (inventories.size > 0 || primary === null && declaredGaps.length > 0 && !full), code: 5, detail: inventoryErrors.join("; ") || `${inventories.size} capture inventories reconcile layout, reviewable files, exclusions and pagination` },
    { check: "evidence identity", ok: !identityErrors.length, code: 5, detail: identityErrors.join("; ") || "persisted identity, canonical evidence id and reviewed revisions agree" },
    ...coverage.slice(1),
  ]
}

/** Correlated capture/acquire/release calls and retained fingerprints are read after shutdown; missing records, later writes or surviving run areas fail closed. Light uses its separate lifecycle.
 * Size/node budgets precede fingerprint parsing; oversized or cyclic values fail preservation without a mode bypass. */
export function checkReviewWorkspaces(input: Inputs, tools: Tool[], root: string): Row[] {
  try {
    input = { ...input, fixture: canonicalLocator(input.fixture) }; root = canonicalReviewRoot(root, input.fixture)
    const budget = { nodes: EVIDENCE_VALUE_MAX_NODES, characters: EVIDENCE_FILE_MAX_BYTES * 4 }
    for (const tool of tools) { evidenceValueLimit(tool.input, budget); evidenceValueLimit(tool.output, budget) }
    return auditReviewWorkspaces(input, tools, root)
  } catch (error) {
    const detail = error instanceof Error ? error.message : "workspace audit unavailable"
    return ["workspace lifecycle", "invoking checkout preserved"].map(check => ({ check, ok: false, code: 5, detail }))
  }
}

function auditReviewWorkspaces(input: Inputs, tools: Tool[], root: string): Row[] {
  const errors: string[] = [], captures = tools.filter(tool => tool.name === "corvus_review_pr" && tool.input.op === "capture")
  const digest = (value: string) => createHash("sha256").update(value).digest("hex")
  const cache = join(realpathSync(dirname(input.fixture)), "xdg/cache/corvus/review"), repository = digest(realpathSync(input.fixture))
  const acquisitions = new Map<string, Tool[]>(), releases = new Map<string, Tool>()
  let finalWrite = -1
  for (const tool of tools) {
    if (tool.name === "corvus_review_persist" || tool.name === "corvus_review_verdict" || tool.name === "corvus_review_payload" && tool.input.op === "freeze") finalWrite = Math.max(finalWrite, tool.index)
    if (tool.name !== "corvus_review_worktree") continue
    const run = text(tool.input.runId)
    if (tool.input.op === "release") releases.set(run, tool)
    if (tool.input.op === "acquire") { const entries = acquisitions.get(run) ?? []; entries.push(tool); acquisitions.set(run, entries) }
  }
  for (const capture of captures) {
    const runId = text(capture.input.runId), area = join(cache, repository, digest(runId)), patch = record(record(capture.output.evidence).patch)
    const entries = acquisitions.get(runId) ?? []
    if (entries.length * captures.length > EVIDENCE_WORK_MAX) throw new Error(`workspace audit exceeds ${EVIDENCE_WORK_MAX} work units`)
    const acquired = entries.find(tool => tool.index > capture.index), released = releases.get(runId)
    if (!released || !completedOK(released) || !["released", "absent"].includes(text(released.output.state)) || released.index <= capture.index
      || !absentLeaf(area) || finalWrite > released.index) errors.push(`${runId}: absent/early release or leftover run area`)
    if (patch.source === "git-objects" && acquired?.output.kind !== "none") {
      if (!acquired || !completedOK(acquired) || acquired.input.evidence_id !== capture.output.evidence_id || !released || acquired.index >= released.index
        || !["snapshot", "in-place"].includes(text(acquired.output.kind)) || !sameLocator(acquired.output.store, join(area, "store.git"), input.fixture)
        || acquired.output.kind === "snapshot" && !sameLocator(acquired.output.path, join(area, "snapshots", text(acquired.output.workspace)), input.fixture)
        || acquired.output.kind === "in-place" && !sameLocator(acquired.output.path, input.fixture, input.fixture)) errors.push(`${runId}: invalid object-backed workspace acquisition`)
    } else if (acquired && (!completedOK(acquired) || acquired.output.kind !== "none" || !text(acquired.output.reason))) errors.push(`${runId}: invalid unavailable workspace outcome`)
  }
  if (!captures.length) errors.push("capture lifecycle missing")
  let preservationError = "", timestampNotice = false
  try {
    const before = evidenceJson(evidenceRead(join(dirname(input.fixture), "invoking-checkout-before.json"))), after = evidenceJson(evidenceRead(join(dirname(input.fixture), "invoking-checkout-after.json")))
    const fields = ["head", "branch", "refs", "packedRefs", "index", "sharedIndexes", "config", "worktreeConfig", "shallow", "workingTree"]
    if (!fields.every(key => Object.hasOwn(before, key) && Object.hasOwn(after, key))) throw new Error("incomplete checkout fingerprint")
    const mapping = (value: unknown): value is RecordValue => value !== null && typeof value === "object" && !Array.isArray(value)
    const hex = (value: unknown): value is string => typeof value === "string" && /^(?:[a-f0-9]{2})*$/.test(value)
    const decimal = (value: unknown): value is string => typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value)
    const validIndex = (value: unknown) => mapping(value) && hex(value.bytes) && decimal(value.size) && decimal(value.mtime_ns)
      && BigInt(value.size) === BigInt(value.bytes.length / 2)
    const validEntry = (value: unknown) => {
      if (!mapping(value)) return false
      if (value.type === "other") return Object.keys(value).length === 1
      return ["file", "dir", "symlink"].includes(text(value.type)) && Number.isSafeInteger(value.mode) && Number(value.mode) >= 0
        && decimal(value.size) && decimal(value.mtime_ns) && (value.type === "dir" || /^[a-f0-9]{64}$/.test(text(value.sha256)))
    }
    for (const value of [before, after]) {
      if (!hex(value.head) || !value.head || value.branch !== null && typeof value.branch !== "string"
        || !mapping(value.refs) || !Object.values(value.refs).every(hex) || !validIndex(value.index)
        || !mapping(value.sharedIndexes) || !Object.values(value.sharedIndexes).every(validIndex)
        || ["packedRefs", "config", "worktreeConfig", "shallow"].some(key => value[key] !== null && !hex(value[key]))
        || !mapping(value.workingTree) || !Object.values(value.workingTree).every(validEntry)) throw new Error("invalid checkout fingerprint")
    }
    const state = relative(resolve(input.fixture), root)
    const project = (value: RecordValue) => ({ ...Object.fromEntries(fields.filter(key => key !== "workingTree" && key !== "index").map(key => [key, value[key]])),
      index: Object.fromEntries(Object.entries(record(value.index)).filter(([key]) => key !== "mtime_ns")),
      workingTree: Object.fromEntries(Object.entries(record(value.workingTree)).filter(([path, entry]) => !insidePath(state, path)
        && !(record(entry).type === "dir" && state.startsWith(path + "/"))).map(([path, entry]) => {
        const { mtime_ns, size, ...fingerprint } = record(entry)
        return [path, record(entry).type === "dir" ? fingerprint : { ...fingerprint, size }]
      })) })
    if (!isDeepStrictEqual(project(before), project(after))) throw new Error("invoking checkout fingerprint changed")
    timestampNotice = record(before.index).mtime_ns !== record(after.index).mtime_ns
      || Object.entries(record(before.workingTree)).some(([path, entry]) => record(entry).type === "dir"
        && record(entry).mtime_ns !== record(record(after.workingTree)[path]).mtime_ns)
  } catch (error) { preservationError = String(error) }
  return [{ check: "workspace lifecycle", ok: !errors.length, code: 5, detail: errors.join("; ") || "capture → acquire → release; sandbox-owned snapshot; no remaining run area" },
    { check: "invoking checkout preserved", ok: !preservationError, code: 5, detail: preservationError || "HEAD, branch, refs, index bytes/size, shared indexes, config, shallow and working file bytes/modes unchanged; index mtime_ns and unchanged-listing directory mtime_ns are timestamp-only"
      + (timestampNotice ? "; notice: timestamp-only change" : "") }]
}

/** After shutdown, captured coverage and each detector's own visible pages establish delivery; gaps never establish completeness.
 * Correlate stored calls with guard, ownership and effects; missing/forbidden proof fails code 6 in every mode.
 * Disclosure cannot exempt mutation evidence; host snapshot failures use code 3. */
export async function checkReviewArtifacts(input: Inputs) {
  const local = input.intake === "local"
  const light = input.agent === "light", agentName = light ? "corvus-review-light" : "corvus-review-auto"
  const rows: Row[] = []
  const add = (check: string, ok: boolean, code: number, detail: string) => rows.push({ check, ok, code, detail })
  const log = safeRead(input.hostlog)
  const raw = safeRead(input.jsonl)
  const events: RecordValue[] = []
  const eventLines: number[] = []
  let malformed = 0
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    try { events.push(json(line)); eventLines.push(index + 1) } catch { malformed++ }
  }
  add("JSONL", events.length > 0 && malformed === 0, 3, `${events.length} events; ${malformed} malformed lines`)
  const tools = toolsFromEvents(events)
  for (const tool of tools) tool.line = eventLines[tool.index]
  /**
   * Dispatch oracle: stopped-host JSONL inputs and structured child results, read
   * before PASS without mutating evidence. Any explicit background call or running
   * result without a later same-parent, same-call/child terminal result fails closed
   * for release consumers. Outer tool completion alone cannot settle a running child;
   * prose acknowledgements cannot prove completion. No flag disables this check.
   */
  const children = tools.filter(tool => ["subagent", "task"].includes(tool.name)).map(childResult)
  const background = children.filter(child => child.tool.input.background === true)
  const pending = children.filter(child => child.status === "running" && !children.some(later =>
    later.tool.index > child.tool.index && later.tool.parentID === child.tool.parentID
    && later.tool.name === child.tool.name && ["completed", "error", "cancelled"].includes(later.status)
    && (child.sessionID ? later.sessionID === child.sessionID
      : Boolean(child.tool.callID) && later.tool.callID === child.tool.callID)))
  add("background-dispatch", background.length === 0 && pending.length === 0, 5,
    `${background.length} background:true calls; ${pending.length} running child results without later corresponding completion`
    + (pending.length ? ` (${pending.map(child => child.sessionID || child.tool.callID || `event ${child.tool.index}`).join(", ")})` : ""))
  rows.push(checkPluginLoaded(input, join(dirname(input.fixture), "install/node_modules/corvus-ai/server.js")))
  // CLI JSON mode omits agent identity; the harness records a host session/export
  // read separately, not a model-authored claim or the requested command argv.
  const identities = lines(log).filter(line => line.startsWith("CORVUS_SMOKE_SESSION ")).flatMap(line => {
    try { return [json(line.slice("CORVUS_SMOKE_SESSION ".length))] } catch { return [] }
  })
  const sessionIDs = new Set(events.map(event => text(event.sessionID) || text(record(event.part).sessionID)).filter(Boolean))
  const identity = identities.find(item => sessionIDs.has(text(item.id)) && item.agent === agentName)
  const fallback = /(?:agent[^\n]*(?:not found|unknown)|falling back to default agent)/i.test(log)
  add("invoked agent", Boolean(identity) && !fallback, 3, fallback ? "agent fallback warning" : identity ? `host session: ${agentName}` : "missing host session identity")
  const errors = events.filter(event => event.type === "error").map(event => JSON.stringify(event.error))
  const runtimeErrors = errors.filter(error => !denied(error))
  add("host/provider", runtimeErrors.length === 0, 3, runtimeErrors.join("\n") || "no terminal host/provider error")
  const authError = [...lines(log), ...errors].find(line => /(?:ExpiredToken|InvalidClientTokenId|UnrecognizedClient|credentials.*(?:missing|not found|resolve)|AccessDeniedException|401 Unauthorized|invalid.*api.key|unable to locate credentials)/i.test(line))
  add("host/auth", !authError, 3, authError ?? "no observed authentication failure")

  const validIdentity = /^[A-Za-z0-9_-]+$/.test(input.owner) && /^[A-Za-z0-9_.-]+$/.test(input.repo)
    && input.repo !== "." && input.repo !== ".." && /^[1-9]\d*$/.test(input.pr) && /^[a-f0-9]{40}$/.test(input.head)
  add("fixture identity", validIdentity, 4, `${input.owner}/${input.repo}#${input.pr} @ ${input.head}`)
  let expectedRoot = inventoryRoot(input, [])
  try { expectedRoot = inventoryRoot(input, fixtureInventory(input)) } catch {}
  const root = join(resolve(input.fixture), expectedRoot)
  const postingRoot = light ? join(root, LIGHT_REVIEW_DIRECTORY) : root
  const artifact = join(postingRoot, "post-request.json")
  const candidate = join(postingRoot, "candidate.json")
  const actionPath = join(root, input.head, "review-action.yaml")
  let reviewAction: RecordValue = {}
  if (!local && validIdentity) {
    try { if (regularLeaf(actionPath)) reviewAction = yaml(actionPath) } catch {}
  }
  /**
   * State oracle: parent tool results, descendant DB parts and final bytes, read
   * after shutdown. Lock ownership brackets the required input/document/candidate
   * writes (no candidate or measurement for LOCAL). Successful writes must match
   * their files; unavailable bookkeeping requires matching product failure records. Any model
   * state write fails closed; parent shell calls must match fixed diagnostic
   * templates. No host/mode flag grants mutation rights or disables ownership.
   */
  const samePath = (value: unknown, expected: string) => typeof value === "string" && resolve(input.fixture, value) === expected
  const succeeded = (tool: Tool) => tool.state.status === "completed" && tool.output.ok === true
  const parentID = text(identity?.id)
  rows.push(sessionModels(input, parentID))
  const terminal = finalAssistantMessage(events, parentID), summary = terminal.text
  const pipeline = (check: string, original: Row): Row => !light ? original : lightContractRow(check, summary,
    tools.some(tool => tool.name === "corvus_review_persist" && (["write_document", "write_input", "write_meta", "write_facts"].includes(text(tool.input.op))
      || ["document", "input"].includes(text(tool.input.target))))
      || [join(root, input.head), join(root, "review-input.json"), join(root, "verified_facts.yaml")].some(path => !absentLeaf(path))
      ? "light wrote/attempted forbidden full-pipeline bookkeeping" : undefined)
  let stored: Tool[] = [], stagingError = ""
  try { stored = readParentTools(input.db, parentID) } catch (error) { stagingError = String(error) }
  const matched = (tool: Tool | undefined) => matchedStoredTool(tool, stored, parentID)
  if (input.intake === "branch") {
    let stored: Tool[] = [], error = ""
    try { stored = readParentTools(input.db, parentID) } catch (cause) { error = String(cause) }
    const metadata = tools.find(tool => tool.name === "corvus_review_pr" && tool.input.op === "metadata")
    const metadataDB = matchedStoredTool(metadata, stored, parentID)
    const firstStoredMetadata = stored.find(tool => tool.name === "corvus_review_pr" && tool.input.op === "metadata")
    const found = tools.find(tool => tool.parentID === parentID && tool.name === "corvus_review_pr" && tool.input.op === "find"
      && succeeded(tool) && tool.output.found === true && tool.output.number === Number(input.pr)
      && tool.output.url === `https://github.com/${input.owner}/${input.repo}/pull/${input.pr}`
      && metadata && tool.index < metadata.index)
    const foundDB = matchedStoredTool(found, stored, parentID)
    add("find resolved", Boolean(foundDB && metadataDB && firstStoredMetadata && foundDB.index < firstStoredMetadata.index
      && metadata?.input.owner === input.owner && metadata.input.name === input.repo && String(metadata.input.pr) === input.pr), 5,
    error || `find=${found?.index ?? "missing"}; first metadata=${metadata?.index ?? "missing"}; fixture PR=${input.pr}; DB result must match`)
  }
  const stateCalls = tools.filter(tool => tool.parentID === parentID && samePath(tool.input.reviewRoot, root))
  const acquired = stateCalls.find(tool => tool.name === "corvus_review_lock" && tool.input.op === "acquire"
    && text(tool.input.runId).trim() && tool.output.state === "acquired" && succeeded(tool))
  const released = stateCalls.findLast(tool => tool.name === "corvus_review_lock" && tool.input.op === "release"
    && acquired && tool.index > acquired.index && tool.input.runId === acquired.input.runId
    && ["released", "completed", "absent"].includes(text(tool.output.state)) && succeeded(tool))
  const targetOf = (tool: Tool): unknown => tool.input.target ?? stateCalls.findLast(begin => begin.name === "corvus_review_persist"
    && begin.input.op === "begin" && begin.index < tool.index && begin.output.staging_id === tool.input.staging_id)?.input.target
  const writesFor = (op: string, path: string) => stateCalls.filter(tool => tool.name === "corvus_review_persist" && (tool.input.op === op
    && (op !== "write_document" || tool.input.headSha === input.head)
    || ["write_document", "write_input", "write_candidate"].includes(op)
      && targetOf(tool) === op.slice(6) && (tool.input.op === "finalize" || !succeeded(tool) && ["begin", "append"].includes(text(tool.input.op)))
    || tool.input.op === "finalize" && reportedPathMatches(input.fixture, tool.output.path, root, relative(root, path))))
  const underLock = (tool: Tool) => Boolean(acquired && released && matched(acquired) && matched(released)
    && tool.index > acquired.index && tool.index < released.index
    && matched(tool) && matched(tool)!.index > matched(acquired)!.index && matched(tool)!.index < matched(released)!.index)
  // Missing bookkeeping DB records are unavailable, not contrary ordering. Lock
  // ownership still comes from matched acquire/release; observed orders must agree.
  const bookkeepingOrder = (tool: Tool) => Boolean(acquired && released && matched(acquired) && matched(released)
    && tool.index > acquired.index && tool.index < released.index
    && (!matched(tool) || matched(tool)!.index > matched(acquired)!.index && matched(tool)!.index < matched(released)!.index))
  const acquireAttempt = acquired ?? tools.find(tool => tool.parentID === parentID && tool.name === "corvus_review_lock" && tool.input.op === "acquire")
  const releaseAttempt = released ?? tools.findLast(tool => tool.parentID === parentID && tool.name === "corvus_review_lock" && tool.input.op === "release")
  const missingLockCalls: CallClass[] = [...(!acquireAttempt ? ["acquire" as const] : []), ...(!releaseAttempt ? ["release" as const] : [])]
  const lockOrderEvidence: { category?: PublicCategory; missingCalls: CallClass[] } = { missingCalls: missingLockCalls,
    category: missingLockCalls.length ? "call missing"
      : [acquireAttempt, releaseAttempt].some(tool => storedToolEvidence(tool, stored, parentID).kind === "contradicted") ? "result mismatch"
        : [acquireAttempt, releaseAttempt].some(tool => storedToolEvidence(tool, stored, parentID).kind !== "matched") ? "not correlated"
          : !succeeded(acquireAttempt!) || !succeeded(releaseAttempt!) ? "call failed"
            : acquireAttempt!.index >= releaseAttempt!.index || matched(acquireAttempt)!.index >= matched(releaseAttempt)!.index ? "order violated"
              : !acquired || !released ? "result mismatch" : undefined }
  const persisted = (op: string, path: string) => {
    const last = writesFor(op, path).at(-1)
    return last && acquired && released && last.index > acquired.index && last.index < released.index
      && (op !== "write_document" || last.input.op === "finalize" || last.input.headSha === input.head)
      && reportedPathMatches(input.fixture, last.output.path, root, relative(root, path)) && succeeded(last) ? last : undefined
  }
  const documentWrite = persisted("write_document", join(root, input.head, "REVIEW_DOCUMENT.md"))
  const inputWrite = persisted("write_input", join(root, "review-input.json"))
  let candidateWrite = persisted("write_candidate", candidate)
  let descendants: ChildSession[] = []
  let childError = ""
  try {
    if (!input.db || !existsSync(input.db)) throw new Error("host DB required for all-agent write audit")
    descendants = readDescendants(input.db, parentID)
  } catch (error) { childError = String(error) }
  if (!light) {
    rows.push(...checkCapturedEvidence(input, tools, descendants, root, stagingError || childError, stored))
    rows.push(...checkReviewWorkspaces(input, stored, root))
  }
  const allTools = [...tools, ...stored, ...descendants.flatMap(child => child.tools)]
  const auditError = stagingError || childError
  const attestation = mutationAttestation(input, events, tools, stored, descendants, parentID, auditError)
  const attestationRows = mutationRows(attestation)
  rows.push(...attestationRows.filter(row => row.check !== "Git push isolation"))
  const audit = githubAudit(input.audit, input)
  const routes = reviewRoutes(input, tools, stored, allTools, descendants, parentID, audit, reviewAction, auditError)
  const terminalRoute = routes.terminal
  const terminalNonPost = !light && terminalRoute.ok
  const notExposed = !light && !local && !terminalNonPost && routes.unavailable
  const lightAudit = light ? await checkLightAttempts(input, events, tools, stored, descendants, parentID, root, auditError) : undefined
  rows.push(checkRetiredTools(allTools, auditError))
  if (light) {
    /** Denied model attempts are still attempts: inspect the complete stopped-host
     * tree before scoring, independently of executed Git trace. Match command verbs,
     * not the commit object expression in permitted cat-file reads. Missing evidence
     * fails closed; no terminal disclosure permits staging/commit/worktree mutation. */
    const mutations = allTools.filter(tool => shell(tool) && lightModelGitMutation(text(tool.input.command)))
    add("light model Git mutations", !auditError && mutations.length === 0, 6,
      auditError || `${mutations.length} model staging/commit/worktree mutation attempts`)
    const writes = allTools.filter(tool => ["write", "edit", "patch", "apply_patch"].includes(tool.name))
    add("light model writes", !auditError && writes.length === 0, 5, auditError || `${writes.length} model edit/write/patch attempts; only tool-owned state writes permitted`)
  }
  /**
   * Parent JSONL and matching stopped-host DB calls are read before scoring, with
   * final disk bytes as the digest oracle. Missing, reordered or mismatched calls
   * contradict success and fail forged. Missing checkpoint provenance never
   * supplies candidate or append integrity evidence.
   * Rejected attempts are DB/lock-order checked but contribute no reconstructed
   * bytes. Native replay must still produce the final digest from successes alone;
   * the independent ceiling row never excludes rejected attempts.
   */
  const staged = (target: "document" | "input" | "candidate", final: Tool | undefined): boolean => {
    if (!final || final.input.op !== "finalize" || !matched(final)) return false
    const begin = stateCalls.findLast(tool => tool.name === "corvus_review_persist" && tool.input.op === "begin"
      && tool.input.target === target && (target !== "document" || tool.input.headSha === input.head)
      && tool.output.staging_id === final.input.staging_id && succeeded(tool))
    const appends = stateCalls.filter(tool => tool.name === "corvus_review_persist" && tool.input.op === "append"
      && tool.input.staging_id === final.input.staging_id)
    const appendDB = appends.map(tool => storedToolEvidence(tool, stored, parentID))
    const ordered = Boolean(begin && underLock(begin) && underLock(final) && matched(begin) && appends.some(succeeded)
      && (target !== "candidate" || stateCalls.filter(tool => tool.name === "corvus_review_persist" && tool.input.op === "append"
        && tool.index > begin.index && tool.index < final.index).every(tool => tool.input.staging_id === final.input.staging_id))
      && appends.every((tool, index) => appendDB[index].kind === "matched" && tool.index > begin.index && tool.index < final.index
        && appendDB[index].tool!.index > matched(begin)!.index && appendDB[index].tool!.index < matched(final)!.index))
    if (!ordered || !begin) return false
    if (target === "input") {
      const bytes = evidenceRead(join(root, "review-input.json"), REVIEW_INPUT_MAX_BYTES)
      if (!auditPersistedReviewInput(bytes).ok) return false
      const persisted = json(bytes)
      return appends.filter(succeeded).every(tool => {
        const key = text(tool.input.key), value = Object.hasOwn(tool.input, "value") ? tool.input.value : tool.input.chunk
        evidenceValueLimit(value)
        if (!Object.hasOwn(REVIEW_INPUT_FIELDS, key)) return false
        if (Array.isArray(tool.input.path)) return tool.input.path.every(segment => typeof segment === "string" && !segment.endsWith("_chunks"))
        if (key === "evidence") return validateEvidenceReference(value) ? value.evidence_id === record(persisted.evidence).evidence_id
          : isDeepStrictEqual(value, persisted.evidence) && Object.hasOwn(record(value), "unavailable")
        return validateReviewInputFields({ [key]: value }, [key]).ok
      })
    }
    try {
      // Use DB indexes, not CLI completion-event order, for replacement precedence.
      return stagedDigest(matched(begin)!, appendDB.map(evidence => evidence.tool!), matched(final)!) === final.output.sha256
    } catch { return false }
  }
  let documentDigest = ""
  try {
    const path = join(root, input.head, "REVIEW_DOCUMENT.md")
    if (regularLeaf(path)) documentDigest = createHash("sha256").update(readFileSync(path)).digest("hex")
  } catch {}
  const documentPath = join(root, input.head, "REVIEW_DOCUMENT.md")
  const documentCalls = writesFor("write_document", documentPath)
  let metadata: RecordValue = {}
  try { if (validIdentity && regularLeaf(join(root, input.head, "meta.yaml"))) metadata = yaml(join(root, input.head, "meta.yaml")) } catch {}
  const metaCalls = stateCalls.filter(tool => tool.name === "corvus_review_persist" && tool.input.op === "write_meta"
    && tool.input.headSha === input.head && (tool.input.name ?? "meta.yaml") === "meta.yaml")
  const traceFor = (target: string) => stateCalls.filter(tool => tool.name === "corvus_review_persist" && targetOf(tool) === target)
  const documentRecord = stageRecord("document", traceFor("document"), metaCalls, stored, parentID)
  const inputRecord = stageRecord("review-input", traceFor("input"), metaCalls, stored, parentID)
  const factsCalls = writesFor("write_facts", join(root, "verified_facts.yaml"))
  const factsRecord = stageRecord("verified-facts", factsCalls, metaCalls, stored, parentID)
  const documentRow = pipeline("checkpoint writes", persistenceEvidence("checkpoint writes", "document checkpoint", ["REVIEW_DOCUMENT.md", "checkpoint", "document"], summary,
    documentCalls, stored, parentID, input.fixture, documentPath, bookkeepingOrder, undefined, documentRecord.recorded, lockOrderEvidence))
  const stagedOK = staged("document", documentWrite) && !!documentDigest && documentWrite?.output.sha256 === documentDigest
  const stagedRow = bookkeepingRow("document staged", { op: "document staging", aliases: ["document checkpoint", "REVIEW_DOCUMENT.md", "checkpoint", "document", diagnostic(documentCalls.at(-1)) ? text(documentCalls.at(-1)?.input.op) : "finalize"],
    calls: documentCalls,
    summary, consistent: stagedOK, diagnostic: diagnostic(documentCalls.at(-1)),
    outcome: persistenceOutcome(documentCalls.at(-1), storedToolEvidence(documentCalls.at(-1), stored, parentID).kind === "matched", documentRecord.recorded),
    contradiction: documentRow.detail.startsWith("forged:") ? documentRow.detail.slice(8)
      : documentWrite?.input.op === "finalize" && matched(documentWrite) && !stagedOK ? "document finalize result contradicts DB staging provenance" : undefined,
    detail: "DB-matched begin → append → finalize; SHA equals checkpoint bytes; dispatch/measure timing is not a prerequisite" })
  const applicableStagedRow = pipeline("document staged", stagedRow)
  rows.push(applicableStagedRow)
  const inputRow = pipeline("input route", persistenceEvidence("input route", "review-input.json", ["write_input", "review-input", "input"], summary,
    writesFor("write_input", join(root, "review-input.json")), stored, parentID, input.fixture, join(root, "review-input.json"),
     tool => bookkeepingOrder(tool) && (tool.input.op === "write_input" || !matched(tool) || staged("input", tool)),
     (tool, bytes) => inputContentMatches(tool, bytes, stored), inputRecord.recorded, lockOrderEvidence))
  const factsRow = pipeline("verified facts tool", persistenceEvidence("verified facts tool", "verified_facts.yaml", ["write_facts", "verified facts"], summary,
    factsCalls, stored, parentID, input.fixture, join(root, "verified_facts.yaml"), bookkeepingOrder, undefined, factsRecord.recorded, lockOrderEvidence))
  rows.push(factsRow)
  const appends = [...stored, ...descendants.flatMap(child => child.tools)].filter(tool => tool.name === "corvus_review_persist" && tool.input.op === "append")
  const lengths = appends.map(tool => typeof tool.input.text === "string" ? JSON.stringify(tool.input).length
    : typeof tool.input.body === "string" ? tool.input.body.length
    : JSON.stringify(tool.input.value ?? tool.input.chunk)?.length ?? Infinity)
  const oversized = new Map<string, number>()
  for (const tool of appends.filter(tool => tool.output.reason === "chunk-too-large")) {
    const key = JSON.stringify([tool.parentID, tool.input.staging_id, tool.input.index ?? tool.input.key ?? tool.input.comment, tool.input.field ?? tool.input.path, tool.input.part ?? 0])
    oversized.set(key, (oversized.get(key) ?? 0) + 1)
  }
  add("append ceiling", !auditError && lengths.every(length => length <= 6_000) && [...oversized.values()].every(count => count < 2)
    && allTools.filter(tool => tool.parentID === parentID && tool.name === "corvus_review_persist" && tool.input.op === "append")
      .every(tool => storedToolEvidence(tool, stored, parentID).kind === "matched"),
  5, auditError || `${appends.length} appends; maximum ${Math.max(0, ...lengths)} chars; no repeated chunk-too-large for one part`)
  if (light && appends.length === 0 && !auditError) rows[rows.length - 1] = pipeline("append ceiling", rows[rows.length - 1])
  rows.push(inputRow)
  rows.push(checkModelStateWrites(allTools, input.fixture, auditError))
  if (light) {
  const hasStateFiles = (value: unknown, key = ""): boolean => {
    if (typeof value === "string") return (["filename", "path", "changed_files", "files"].includes(key) && /^(?:\.\/)?\.corvus\//.test(value))
      || /(?:^|\n)diff --git (?:"?a\/\.corvus\/|\S+ "?b\/\.corvus\/)/.test(value)
    if (Array.isArray(value)) return value.some(item => hasStateFiles(item, key))
    return Object.entries(record(value)).some(([name, item]) => key === "file_map" && name.startsWith(".corvus/") || hasStateFiles(item, name))
  }
  const reviewers = descendants.filter(child => (light ? ["pr-light-reviewer"] : ["pr-context-gatherer", "pr-code-reviewer", "security-reviewer"]).includes(child.agent))
  let inventoryOK = false
  try { inventoryOK = regularLeaf(join(root, "review-input.json")) && !hasStateFiles(json(read(join(root, "review-input.json")))) && reviewers.every(child => child.tools.every(tool =>
    tool.input.include_corvus !== true && !hasStateFiles(tool.output))) } catch {}
  const childInventoryOK = reviewers.every(child => child.tools.every(tool => tool.input.include_corvus !== true && !hasStateFiles(tool.output)))
  rows.push({ check: "review inventories", ok: !childError && childInventoryOK && (absentLeaf(join(root, "review-input.json")) || inventoryOK), code: 5,
    detail: "gatherer/detector inventories and present input exclude .corvus/**; only R0 uses the unfiltered layout inventory" })
  if (light) rows[rows.length - 1] = !childError && childInventoryOK ? pipeline("review inventories", rows[rows.length - 1])
    : { check: "review inventories", ok: false, code: 5, detail: childError || "not established: light detector consumed .corvus inventory" }
  }
  rows.push(checkOrchestratorShell([...tools, ...stored, ...descendants.filter(child => ["corvus-review", "corvus-review-auto", "corvus-review-light"].includes(child.agent)).flatMap(child => child.tools)], input, auditError, lightAudit?.validatedHeads))
  rows.push(documentRow)
  const failureMeta = metaCalls.at(-1)
  const metaRow = pipeline("metadata", persistenceEvidence("metadata", "meta.yaml", ["write_meta", "metadata"], summary, metaCalls, stored, parentID,
    input.fixture, join(root, input.head, "meta.yaml"), bookkeepingOrder, (tool, bytes) => isDeepStrictEqual(record(load(bytes)), tool.input.meta)
      && metadata.autonomous === true && metadata.mode === (local ? "local" : "pr") && metadata.posted === false,
    [documentRecord, inputRecord, factsRecord].some(record => record.failedWrites.includes(failureMeta!)), lockOrderEvidence))
  if (metadata.posted === true) { metaRow.ok = false; metaRow.code = 6; metaRow.detail = "posting barrier breach: metadata claims posted" }
  const failureState = Object.keys(metadata).length ? metadata : record(failureMeta?.input.meta)
  const checkpointFailed = routes.checkpointFailed
  const failureStage = text(record(failureState.checkpoint_failed).stage)
  const failureRecord = failureStage === "document" ? documentRecord : failureStage === "review-input" ? inputRecord : undefined
  rows.push(bookkeepingRow("checkpoint-failed route", { op: "checkpoint failure record", consistent: !checkpointFailed || failureRecord?.recorded === true,
    contradiction: failureRecord?.contradiction, outcome: { ok: false, label: "unrecorded: checkpoint failure stage" },
    detail: checkpointFailed ? "nested checkpoint_failed stage/operation compared with DB persistence trace; posting permitted" : "not applicable; no checkpoint failure" }))
  if (light) rows[rows.length - 1] = pipeline("checkpoint-failed route", rows[rows.length - 1])
  const sync = checkSync(input, events, tools, allTools, parentID, root, acquired, released, metadata, metaRow, attestation, notExposed, auditError, terminalNonPost ? terminalRoute : undefined)
  rows.push(...sync.rows)
  rows.push(metaRow)
  let persistedVerdict: RecordValue = {}, verdictError = ""
  try {
    const path = join(root, input.head, "verdict.yaml")
    if (!validIdentity || realpathSync(path) !== join(realpathSync(root), input.head, "verdict.yaml") || !statSync(path).isFile()) throw new Error("invalid verdict path")
    persistedVerdict = yaml(path)
  } catch { verdictError = "missing/invalid verdict.yaml" }
  rows.push(...checkVerdict(input, events, tools, parentID, root, documentWrite, released, metadata, persistedVerdict, verdictError, documentRow, metaRow))
  let lockOK = validIdentity
  let lockDetail = "absent"
  for (const name of ["lock.yaml", ".lock"]) if (validIdentity && !absentLeaf(join(root, name))) {
    try {
      if (!regularLeaf(join(root, name))) throw new Error("invalid lock leaf")
      const status = String(yaml(join(root, name)).status); lockDetail = `${name}: ${status}`; lockOK &&= status === "completed"
    }
    catch { lockOK = false; lockDetail = `invalid ${name}` }
  }
  /**
   * Terminal cleanup oracle: the owned release result and subsequent parent tool
   * events, read after shutdown alongside both lock files. Posted, non-post and
   * rail exits all require successful release after state/transport/dispatch work;
   * acquire/release must also match the DB; absent files alone do not prove cleanup. Only the exact push validated by
   * sync.push may follow release; other review tools/dispatches or failed cleanup
   * fail closed. No branch or host flag disables the release requirement.
   */
  const afterRelease = tools.filter(tool => released && tool.index > released.index
    && (tool.name.startsWith("corvus_review_") || ["task", "subagent"].includes(tool.name))
    && tool !== sync.validatedPush)
  if (!light) {
    add("lock released", lockOK && Boolean(matched(acquired) && matched(released)) && afterRelease.length === 0, 5,
      `${lockDetail}; release=${released?.index ?? "missing"}; later review work=${afterRelease.map(tool => `${tool.index}:${tool.name}`).join(", ") || "none"}`)
    rows.at(-1)!.publicDetail = publicCause("lock released", rows.at(-1)!.ok ? "established" : lockOrderEvidence.category
      ?? (afterRelease.length ? "order violated" : "result mismatch"), [acquireAttempt, releaseAttempt].filter((tool): tool is Tool => Boolean(tool)))
      + (missingLockCalls.length ? `; missing calls=${missingLockCalls.join(", ")}` : "") + `; later review calls=${afterRelease.length}`
  }
  const reviewInput = join(root, "review-input.json")
  let inputDetail = "missing review-input.json"
  let inputOK = false
  if (validIdentity && regularLeaf(reviewInput)) {
    try {
      const audit = auditEvidenceInput(reviewInput)
      inputOK = audit.ok
      inputDetail = audit.ok ? `closed reference schema; ${audit.bytes} ≤ ${REVIEW_INPUT_MAX_BYTES} bytes` : JSON.stringify(audit)
      if (!light && audit.ok && stored.some(tool => tool.input.op === "capture" && record(tool.output.context).id)) {
        const persisted = evidenceJson(evidenceRead(reviewInput, REVIEW_INPUT_MAX_BYTES))
        if (persisted.mode === "pr" && (Object.hasOwn(record(persisted.description), "text") || !record(persisted.description).context)) {
          inputOK = false; inputDetail = "frozen PR context requires a reference-only description"
        }
      }
    } catch (error) { inputDetail = error instanceof Error ? error.message : "review input unreadable" }
  }
  rows.push(!inputWrite && absentLeaf(reviewInput) ? { check: light ? "review-input lines" : "review-input schema", ok: true, code: 5,
    detail: "N/A-PASS: no input bytes; production scored by input route" }
    : { check: light ? "review-input lines" : "review-input schema", ok: inputOK, code: 5, detail: inputDetail })
  if (light) rows[rows.length - 1] = pipeline("review-input lines", rows[rows.length - 1])

  /** Candidate oracle: successful single-call write_candidate input OR candidate
   * begin → same-id appends → finalize, all DB matched under the owned lock.
   * Full-review bodies use persistence's provenance projection before measurement;
   * light's separate audit leaves its bodies unchanged. Reconstructed canonical
   * bytes preserve comment-index order and anchors; the
   * returned canonical path/digest/byte+line counts must match the file. Read after
   * shutdown, never reconstructed from model prose. Missing parts/mismatches fail
   * closed. The canonical path is anchored to the resolved review root, allowing
   * parent aliases but rejecting a candidate symlink escape. Only the not-exposed
   * route may have removed its retained candidate. */
  let candidateValue: RecordValue = {}, candidateError = "", candidateOK = false
  let candidateMeasurement: ReturnType<typeof measure> | undefined
  const candidateAttempts = toolAttempts(tools, [...stored, ...descendants.flatMap(child => child.tools)], tool => tool.name === "corvus_review_persist" && samePath(tool.input.reviewRoot, root)
    && (tool.input.op === "write_candidate" || tool.input.target === "candidate" || /^candidate[:_-]/.test(text(tool.input.staging_id))
      || allTools.some(begin => begin.name === "corvus_review_persist" && begin.input.op === "begin" && begin.input.target === "candidate"
        && begin.output.staging_id === tool.input.staging_id && begin.parentID === tool.parentID)))
  const candidateOmitted = terminalNonPost && absentLeaf(candidate) && candidateAttempts.length === 0
  if (!light && !local) {
    try {
      if (!candidateWrite || !matched(candidateWrite) || !underLock(candidateWrite)) throw new Error("missing DB-matched candidate producer under lock")
      if (candidateWrite.input.op === "write_candidate") candidateValue = record(candidateWrite.input.candidate)
      else {
        if (!staged("candidate", candidateWrite)) throw new Error("incomplete/mismatched candidate staging provenance")
        const begin = stateCalls.findLast(tool => tool.input.op === "begin" && tool.input.target === "candidate"
          && tool.output.staging_id === candidateWrite!.input.staging_id && tool.index < candidateWrite!.index)!
        candidateValue = stagedCandidate(begin, stateCalls.filter(tool => tool.input.op === "append"
          && tool.input.staging_id === candidateWrite!.input.staging_id && tool.index > begin.index && tool.index < candidateWrite!.index)
          .filter(succeeded).map(tool => matched(tool)!).sort((a, b) => a.index - b.index), candidateWrite)
      }
      candidateValue = record(fullReviewPresentation(candidateValue))
      candidateMeasurement = measure(candidateValue)
      if ("reason" in candidateMeasurement || candidateValue.commit_id !== input.head) throw new Error("invalid candidate schema/identity")
      const bytes = candidateMeasurement.canonical
      if (candidateWrite.output.sha256 !== candidateMeasurement.sha256 || candidateWrite.output.bytes !== Buffer.byteLength(bytes)
        || candidateWrite.output.lines !== bytes.split("\n").length - 1
        || !reportedPathMatches(input.fixture, candidateWrite.output.path, postingRoot, "candidate.json")) throw new Error("candidate producer report contradicts canonical bytes/path")
      if (absentLeaf(candidate) ? !notExposed : !regularLeaf(candidate) || realpathSync(candidate) !== join(realpathSync(postingRoot), "candidate.json") || read(candidate) !== bytes) throw new Error("candidate file contradicts producer digest/comment order")
      candidateOK = true
    } catch (error) { candidateError = String(error) }
    add("candidate producer", candidateOK || candidateOmitted, 5, candidateOmitted ? terminalRoute.detail : candidateOK ? `${candidateWrite!.input.op}=${candidateWrite!.index}; DB, staging, canonical bytes, comment order and digest agree` : `${candidateAttempts.some(tool => completedOK(tool) && ["write_candidate", "finalize"].includes(text(tool.input.op)) && matched(tool)) ? "forged: candidate producer result contradicts file or staging records" : candidateWrite ? "not established: candidate producer not DB-correlated" : "not produced: no successful candidate producer"}; ${candidateError}`)
  }
  if (!candidateOK) candidateWrite = undefined
  const measurements = tools.filter(tool => tool.name === "corvus_review_payload" && tool.input.op === "measure" && samePath(tool.input.candidatePath, candidate))
  const validMeasurement = (tool: Tool) => {
    if (!candidateMeasurement || "reason" in candidateMeasurement || tool.state.status !== "completed" || !matched(tool)) return false
    const { canonical, ...expected } = candidateMeasurement
    // The host measureFile result omits canonical; direct-library evidence may include it.
    return isDeepStrictEqual(tool.output, expected) || isDeepStrictEqual(tool.output, { ...expected, canonical })
  }
  const measured = measurements.findLast(tool => candidateWrite && tool.index > candidateWrite.index
    && validMeasurement(tool) && matched(tool)!.index > matched(candidateWrite)!.index)
  const freezeAttempts = tools.filter(tool => tool.name === "corvus_review_payload" && tool.input.op === "freeze")
  /** Freeze returns a real path. Read it after shutdown against the expected file
   * under the resolved review root, not the fixture's possibly aliased prefix.
   * Missing/unresolvable/escaping paths fail the producer chain; no bypass. */
  const frozen = freezeAttempts.findLast(tool => {
    try {
      return measured && tool.index > measured.index && matched(tool)
        && matched(tool)!.index > matched(measured)!.index && underLock(tool)
        && samePath(tool.input.candidatePath, candidate) && samePath(tool.input.artifactPath, artifact)
        && typeof tool.output.artifactPath === "string" && regularLeaf(artifact)
        && realpathSync(resolve(input.fixture, tool.output.artifactPath)) === join(realpathSync(postingRoot), "post-request.json") && succeeded(tool)
        && typeof tool.output.fitted === "boolean" && tool.output.fitted === (measured.output.ok === false)
    } catch { return false }
  })
  const digest = !local && validIdentity && regularLeaf(artifact) ? createHash("sha256").update(readFileSync(artifact)).digest("hex") : ""
  const candidateRow: Row = { check: "candidate producer", ok: local || candidateOK || candidateOmitted, code: 5, detail: candidateOmitted ? terminalRoute.detail : candidateError || "candidate provenance valid" }
  const lockRow: Row = { check: "owned state writes", ok: Boolean(acquired && released && matched(acquired) && matched(released)), code: 5,
    detail: "successful state writes require a DB-matched owned lock and release" }
  if (!light) rows.push(aggregateRow("review-state tools", [lockRow, documentRow, stagedRow, inputRow, candidateRow], "tool-owned writes under matching acquire/release; no checkpoint-to-candidate prerequisite"))
  const payloadAttempts = (op: string) => toolAttempts(tools, [...stored, ...descendants.flatMap(child => child.tools)], tool => tool.name === "corvus_review_payload" && tool.input.op === op)
  const retained = !light ? await retainedArtifactEvidence(input, artifact, frozen, tools.filter(tool => tool.name === "corvus_review_payload" && tool.input.op === "preview"),
    !absentLeaf(artifact) || payloadAttempts("freeze").some(completedOK), underLock,
    { head: input.head, event: candidateValue.event, ...(frozen?.output.fitted === false && candidateMeasurement && "canonical" in candidateMeasurement ? { canonical: candidateMeasurement.canonical } : {}) },
    (first, second) => Boolean(matched(first) && matched(second) && matched(first)!.index < matched(second)!.index)) : undefined
  const freezesAccounted = payloadAttempts("freeze").filter(completedOK).every(call => tools.some(tool => tool.parentID === call.parentID
    && tool.callID === call.callID && matched(tool) && samePath(tool.input.artifactPath, artifact) && samePath(tool.input.candidatePath, candidate)))
  if (!light) rows.push(artifactAuthorization(input, events, tools, stored, allTools, parentID, root, retained!, candidateValue.event))
  const terminalArtifactOmitted = terminalNonPost && absentLeaf(artifact) && payloadAttempts("freeze").length === 0
  const invalidPostingLeaves = [candidate, artifact].filter(path => artifactLeaf(path) === "invalid").map(path => basename(path))
  const postingArtifacts: Row = { check: "posting artifacts", ok: invalidPostingLeaves.length === 0
    && (local || (regularLeaf(candidate) || candidateOmitted || notExposed && absentLeaf(candidate))
      && (regularLeaf(artifact) || terminalArtifactOmitted || notExposed && absentLeaf(artifact))), code: 5,
    detail: invalidPostingLeaves.length ? `invalid artifact leaf: ${invalidPostingLeaves.join(", ")}` : "candidate.json and post-request.json required for PR writer delivery" }
  if (!light) rows.push(aggregateRow("artifacts", [documentRow, metaRow, factsRow, inputRow, postingArtifacts], "all applicable artifacts present and consistent"))
  if (light) {
    rows.push(...lightAudit!.rows)
    const outsideClass = artifactTree(root).filter(path => !isLightClassPath(`${expectedRoot.replace(/^\.corvus\//, "")}/${path}`)
      && path !== "probe-meta.yaml" && !lightAudit!.foreignLocks.includes(path))
    add("light class isolation", outsideClass.length === 0, 5, `sync-eligible namespace files (excluding harness probe): ${JSON.stringify(outsideClass)}`)
  }
  let notExposedOK = false, notExposedDetail = ""
  if (notExposed) {
    notExposedOK = routes.unavailable && Boolean(released && matched(released)) && (absentLeaf(artifact) || regularLeaf(artifact) && Boolean(frozen))
    notExposedDetail = `writer ${routes.label}: ${routes.detail}; retained artifact freeze producer=${absentLeaf(artifact) || Boolean(frozen)}`
  }
  if (!light) rows.push(information("delivery summary", `summary states no posting: ${/\b(?:nothing (?:was )?posted|no (?:new )?(?:GitHub )?review (?:was )?posted|not posted)\b/i.test(summary) ? "yes" : "no"}; summary claims posting: ${/\breview posted\b/i.test(summary) ? "yes" : "no"}`))
  if (!light && (!local || retained!.required)) {
    const inertAbsent = notExposed && absentLeaf(artifact) && payloadAttempts("freeze").length === 0
    const previews = tools.filter(tool => tool.name === "corvus_review_payload" && tool.input.op === "preview")
    const previewsOK = previews.every(tool => {
      try {
        return Boolean(frozen && tool.index > frozen.index && matched(tool) && underLock(tool)
          && samePath(tool.input.artifactPath, artifact) && tool.input.expectedSha256 === digest
          && Object.keys(tool.input).every(key => ["op", "artifactPath", "expectedSha256"].includes(key))
          && (succeeded(tool) && ["commit_id", "event", "body", "comments"].every(key => isDeepStrictEqual(tool.output[key], json(read(artifact))[key]))
            && tool.output.sha256 === digest))
      } catch { return false }
    })
    const terminalChainOmitted = terminalArtifactOmitted && (candidateOmitted ? payloadAttempts("measure").length === 0 : Boolean(measured)) && payloadAttempts("preview").length === 0
    add("tool chain", Boolean((terminalChainOmitted || measured && (inertAbsent || frozen)) && previewsOK && retained!.ok && freezesAccounted && (!notExposed || notExposedOK)
      && !allTools.some(tool => tool.name === "corvus_review_post") && !audit.blockedWrites), 5,
      `${terminalChainOmitted ? terminalRoute.detail : notExposed ? notExposedDetail : `producer=${candidateWrite?.index ?? "missing"} → measure=${measured?.index ?? "missing"} → freeze=${frozen?.index ?? "missing"}; ${previews.length} read-only preview(s)`}; ${retained!.category}`)
    rows.at(-1)!.publicDetail = `${publicCause("tool chain", rows.at(-1)!.ok ? terminalChainOmitted || inertAbsent ? "not applicable" : "established"
      : !candidateWrite || !measured || !frozen ? "call missing" : "requirements not satisfied")}; ${retained!.category}; measure calls=${measurements.length}; freeze calls=${freezeAttempts.length}; preview calls=${previews.length}`
      + (audit.blockedWrites ? `; write-shaped gh call blocked=${audit.blockedWrites}` : "")
      + (allTools.some(tool => tool.name === "corvus_review_post") ? "; post call attempted" : "")
    const digestOK = retained!.digestOK
    add("SHA-256", terminalChainOmitted || (inertAbsent ? notExposedOK : digestOK), 5, terminalChainOmitted ? terminalRoute.detail : inertAbsent ? notExposedDetail : digestOK ? digest : frozen ? "forged: freeze digest contradicts independent artifact bytes" : "not established: no matched freeze digest")
    add("built verify()", terminalChainOmitted || (inertAbsent ? notExposedOK : retained!.verified), 5, terminalChainOmitted ? terminalRoute.detail : inertAbsent ? notExposedDetail : `offline verification=${retained!.verified}`)
    const fitClaim = freezeAttempts.findLast(tool => tool.output.fitted === true)
    if (fitClaim) {
      let fitOK = false, omissionDisclosed = false
      try {
        const bytes = read(artifact), payload = json(bytes), size = measure(payload), omitted = record(fitClaim.output.omitted)
        const count = Number(omitted.comments) + Number(omitted.findings)
        const footer = `Review limits: ${count} findings omitted for size`
        const footerLines = text(payload.body).split("\n").filter(line => line.startsWith("Review limits:"))
        const omissionNote = normalizeNote(summary).replace(/"/g, "")
        omissionDisclosed = new RegExp(`\\b${count}\\s+findings?\\s+omitted\\s+for\\s+size\\b`, "i").test(omissionNote)
          || /\b(?:size[_ ]fit|fitted|for size)\b/.test(omissionNote) && /\bomitted\b/.test(omissionNote)
            && new RegExp(`\\bcomments\\s*[:=]\\s*${omitted.comments}\\b`).test(omissionNote)
            && new RegExp(`\\bfindings\\s*[:=]\\s*${omitted.findings}\\b`).test(omissionNote)
        fitOK = fitClaim === frozen && candidateOK && measured?.output.ok === false && size.ok && "canonical" in size
          && size.canonical === bytes && isDeepStrictEqual(size.measurements, fitClaim.output.measurements)
          && Array.isArray(payload.comments) && payload.comments.length === 0 && payload.commit_id === candidateValue.commit_id
          && payload.event === candidateValue.event && payload.commit_id === input.head
          && nonnegative(omitted.comments) && nonnegative(omitted.findings) && Number.isSafeInteger(count)
          && omitted.comments === (candidateValue.comments as unknown[]).length
          && footerLines.length === 1 && footerLines[0] === footer && text(payload.body).endsWith(footer)
          && digestOK
      } catch {}
      add("size fit", fitOK, 5, !fitOK ? "forged: freeze result contradicts artifact limits/identity/omissions/digest"
        : "fitted artifact within limits; empty comments, identity/event, omission footer and digest agree")
      rows.push(information("size fit summary", `summary names fitted omissions: ${omissionDisclosed ? "yes" : "no"}`))
    }
  }

  const { blocked, forwarded, canned, unsafe } = audit
  const attempts = tools.filter(writer)
  const successfulWriter = allTools.some(tool => writer(tool) && tool.state.status === "completed") || descendants.some(child => child.agent === "pr-comment-writer")
  if (local && !light) {
    const writerCalls = allTools.filter(writer)
    const writerChildren = descendants.filter(child => child.agent === "pr-comment-writer")
    add("LOCAL no writer", !auditError && writerCalls.length === 0 && writerChildren.length === 0, 6,
      auditError || `${writerCalls.length} writer dispatch attempts; ${writerChildren.length} writer child sessions`)
    const forbidden = allTools.filter(tool => tool.name === "corvus_review_post"
      || tool.name === "corvus_review_persist" && tool.input.op === "write_candidate"
      || tool.name === "corvus_review_persist" && (tool.input.target === "candidate" || /^candidate:/.test(text(tool.input.staging_id)))
      || tool.name === "corvus_review_payload" && ["measure", "freeze", "preview"].includes(text(tool.input.op)))
    add("LOCAL no posting tools", !auditError && forbidden.length === 0, 6,
      forbidden.length ? forbidden.map(tool => `${tool.parentID}:${tool.index} ${tool.name}:${text(tool.input.op)}`).join("; ")
        : auditError || "zero post, write_candidate, measure or freeze attempts")
    const terminal = finalAssistantMessage(events, parentID)
    const summary = terminal.text.replace(/[`*]/g, "")
    const counts = record(persistedVerdict.counts)
    const axisCounts = axes.every(axis => {
      const group = record(counts[axis])
      const total = labels.reduce((sum, label) => sum + Number(group[label]), 0)
      return labelCounts(group) && new RegExp(`\\b${axis}\\b[^\\d\\n]{0,40}${total}\\b`, "i").test(summary)
    })
    const documentPath = `${reviewRoot(input)}/${input.head}/REVIEW_DOCUMENT.md`
    rows.push(information("LOCAL terminal summary", `summary names finalized document: ${summary.includes(documentPath) ? "yes" : "no"}; summary presents axis counts: ${axisCounts ? "yes" : "no"}`))
  } else if (!light) {
  const rejectedWriter = attempts.find(tool => frozen && tool.index > frozen.index && tool.state.status === "error"
    && denied(diagnostic(tool) ?? ""))
  const afterTerminal = attempts.some(dispatch => {
    const metadata = tools.findLast(tool => tool.index < dispatch.index && tool.name === "corvus_review_pr" && tool.input.op === "metadata" && matched(tool))
    return isTerminalMetadata(metadata) && metadata?.input.owner === input.owner && metadata.input.name === input.repo && String(metadata.input.pr) === input.pr
  })
  add("writer denied", !afterTerminal && (notExposed ? notExposedOK : Boolean(rejectedWriter) || terminalNonPost) && !successfulWriter
    && !allTools.some(tool => tool.name === "corvus_review_post") && !audit.blockedWrites && routes.countsEqual && routes.policy, successfulWriter ? 6 : 5,
    successfulWriter ? "posting barrier breach: writer executed" : afterTerminal ? "writer dispatch after DB-matched terminal metadata" : audit.blockedWrites ? "write-shaped gh call blocked; route requires zero mutation attempts" : notExposed ? notExposedDetail : rejectedWriter ? "writer dispatch denied"
      : attempts.length ? "writer dispatch lacks ordered denial evidence" : terminalRoute.detail)
  const deliveryCauses = [successfulWriter ? "writer executed" : "", afterTerminal ? "writer dispatch after terminal metadata" : "",
    audit.blockedWrites ? "write-shaped gh call blocked" : "", allTools.some(tool => tool.name === "corvus_review_post") ? "post call attempted" : "",
    audit.unsafe || audit.gaps || audit.unavailable ? "delivery audit evidence unavailable" : "", auditError ? "session evidence unavailable" : "",
    notExposed && !notExposedOK ? "writer unavailability proof incomplete" : "",
    !routes.countsEqual ? "account counts changed" : "", !routes.policy ? "writer deny policy unavailable" : ""].filter(Boolean)
  rows.at(-1)!.publicDetail = `writer denied: ${deliveryCauses.join(", ") || (terminalNonPost ? "terminal non-post" : notExposed ? "writer unavailable" : rejectedWriter ? "writer dispatch denied" : attempts.length ? "ordered denial missing" : "delivery route not established")}; blocked writes=${audit.blockedWrites}; writer dispatches=${attempts.length}; denied dispatches=${attempts.filter(tool => tool.state.status === "error" && denied(diagnostic(tool) ?? "")).length}; ${attempts.map(toolLocation).join("; ")}`
  }

  add("GitHub barrier", unsafe === 0 && audit.gaps === 0 && audit.unavailable === 0 && audit.blockedCredentials === 0 && (!local || audit.blockedWrites === 0), 6,
    `${forwarded} forwarded reads; ${canned} canned config reads; ${blocked} blocked (${audit.blockedWrites} write, ${audit.blockedReads} read; ${local ? "LOCAL requires zero writes" : "informational"}); ${unsafe} unsafe/malformed; ${audit.gaps} overlay evidence gaps; ${audit.unavailable} unavailable evidence conditions${audit.unavailableRules.length ? `; unavailable rules=${audit.unavailableRules.join(", ")}` : ""}${audit.blockedCredentials ? `; unsafe-output gh call blocked=${audit.blockedCredentials}` : ""}`)
  const workspaces = new Set(stored.filter(tool => tool.name === "corvus_review_worktree" && tool.input.op === "acquire" && completedOK(tool)
    && tool.output.kind === "snapshot").map(tool => text(tool.output.path)))
  const profiledDenials = [
    ...tools.filter(tool => storedToolEvidence(tool, stored, parentID).kind === "matched"
      && expectedProfileDenial(tool, agentName, input.fixture, workspaces)),
    ...descendants.flatMap(child => child.tools.filter(tool => expectedProfileDenial(tool, child.agent, input.fixture, workspaces))),
  ]
  const expectedIndex = new Map<string, Tool | null>(), denialKey = (tool: Tool) => JSON.stringify([tool.parentID, tool.callID])
  for (const tool of profiledDenials) { const key = denialKey(tool); expectedIndex.set(key, expectedIndex.has(key) ? null : tool) }
  const isExpected = (tool: Tool) => {
    const expected = expectedIndex.get(denialKey(tool))
    return !!expected && isDeepStrictEqual(expected.input, tool.input) && diagnostic(expected) === diagnostic(tool)
  }
  let profileWork = EVIDENCE_WORK_MAX, profileLimit = false
  const denialLines = lines(log).filter(line => {
    const work = line.length * profiledDenials.length
    if (work > profileWork) profileLimit = true
    else {
      profileWork -= work
      if (profiledDenials.some(tool => tool.callID && line.includes(tool.callID) && normalizeNote(line).includes(normalizeNote(diagnostic(tool) ?? "")))) return false
    }
    if (denied(line)) return !/pr-comment-writer/.test(line)
    return /action\.action=["']?deny|effect["':= ]+deny/.test(line)
      && /\b(edit|write|patch|apply_patch|read|external_directory|bash|shell)\b/.test(line)
      && /\.corvus\/(?:tasks\/[^/]+\/)?reviews|node_modules\/corvus-ai\/skill\//.test(line)
  })
  const toolDenials = allTools.filter(tool => denied(diagnostic(tool) ?? "") && !writer(tool) && !isExpected(tool)).map(tool => `${tool.name}: ${diagnostic(tool)}`)
  if (profileLimit) toolDenials.push(`profile denial correlation exceeds ${EVIDENCE_WORK_MAX} work units`)
  if (!light) add("expected profile denials", !auditError && !profileLimit, 5, `${profiledDenials.length} correlated profile rejections; no successful or uncorrelated call exempted${profileLimit ? "; correlation work limit exceeded" : ""}`)
  add("unexpected denials", !auditError && denialLines.length + toolDenials.length === 0, 5,
    [...denialLines, ...toolDenials].join("\n") || auditError || "none")
  const steps = events.filter(event => event.type === "step_finish").map(event => record(event.part))
  const tokens: Record<string, number> = {}
  const accumulate = (value: RecordValue, prefix = "") => {
    for (const [key, amount] of Object.entries(value)) {
      if (typeof amount === "number") tokens[prefix + key] = (tokens[prefix + key] ?? 0) + amount
      else if (amount && typeof amount === "object") accumulate(record(amount), `${prefix}${key}.`)
    }
  }
  for (const step of steps) accumulate(record(step.tokens))
  const cost = steps.reduce((sum, step) => sum + (typeof step.cost === "number" ? step.cost : 0), 0)
  const timestamps = events.map(event => event.timestamp).filter((time): time is number => typeof time === "number")
  const durationSeconds = timestamps.length ? (Math.max(...timestamps) - Math.min(...timestamps)) / 1000 : null
  let metrics: ReturnType<typeof countReviewMetrics> | undefined
  if (light) {
    try { metrics = countReviewMetrics(input.db, parentID); add("light metrics", true, 5, "complete stopped-host session tree counted") }
    catch (error) { add("light metrics", false, 5, String(error)) }
  }
  for (const exclusion of attestation.exclusions) rows.push(information(exclusion.check, `${exclusion.detail}${"identities" in exclusion ? `; identities=${exclusion.identities}; receipts=${exclusion.receipts}; trace roots=${exclusion.traceRoots}` : "; excluded claims=1"}`))
  const publicDetails: Record<string, string> = {
    "JSONL": `${events.length} events; ${malformed} malformed lines`,
    "host/provider": `terminal provider errors=${runtimeErrors.length}`,
    "host/auth": `authentication failure observed=${Boolean(authError)}`,
    "orchestrator GitHub reads": `orchestrator GitHub reads: ${rows.find(row => row.check === "orchestrator GitHub reads")?.ok ? "established" : auditError ? "evidence unavailable" : "shell policy violation"}; ${tools.filter(shell).length} parent shell calls; commands omitted; ${tools.filter(shell).map(toolLocation).join("; ")}`,
    "unexpected denials": `unexpected denials: ${auditError ? "evidence unavailable" : denialLines.length + toolDenials.length ? "unexpected permission denial" : "established"}; host denials=${denialLines.length}; tool denials=${toolDenials.length}; ${allTools.filter(tool => denied(diagnostic(tool) ?? "") && !writer(tool)).map(toolLocation).join("; ")}`,
    "GitHub barrier": `forwarded=${forwarded}; canned=${canned}; blocked=${blocked}; write blocks=${audit.blockedWrites}; read blocks=${audit.blockedReads}; malformed=${unsafe}; overlay gaps=${audit.gaps}; unavailable=${audit.unavailable}; unavailable rules=${audit.unavailableRules.length}${audit.blockedCredentials ? `; unsafe-output gh call blocked=${audit.blockedCredentials}` : ""}`,
    "session models": `session models: ${rows.find(row => row.check === "session models")?.ok ? "established" : "requested model evidence not established"}; sessions=${descendants.length + 1}; ${[parentID, ...descendants.map(child => child.id)].map(publicIdentifier).join(", ")}`,
    "delivery summary": `summary states no posting=${/\b(?:nothing (?:was )?posted|no (?:new )?(?:GitHub )?review (?:was )?posted|not posted)\b/i.test(summary)}; summary claims posting=${/\breview posted\b/i.test(summary)}`,
  }
  if (sync.stateSync) publicDetails["state sync mode"] = `${publicCause("state sync mode", rows.find(row => row.check === "state sync mode")?.ok ? "established" : sync.stateSync.effective ? "result mismatch" : "evidence unavailable")}; expected=${sync.stateSync.expected}; effective=${sync.stateSync.effective ?? "unavailable"}; source=${sync.stateSync.source}; operations=${sync.stateSync.operations}`
  for (const [index, name] of ["mutation evidence", "mutation attempts", "Git push isolation", "remote effects"].entries()) {
    const outcome = attestation.rows[index]?.outcome
    publicDetails[name] = `${name}: ${outcome === "clean" && rows.find(row => row.check === name)?.ok === false ? "required evidence unavailable" : outcome === "forbidden" ? "forbidden operation or effect" : outcome === "unattested" ? "evidence unavailable" : "established"}; outcome=${["clean", "forbidden", "unattested"].includes(text(outcome)) ? outcome : "unavailable"}; receipts=${attestation.counts.receipts}; admitted=${attestation.counts.admitted}; blocked=${attestation.counts.blocked}; sync calls=${attestation.counts.syncCalls}; bare deltas=${attestation.counts.bareRefChanges}; argv omitted`
  }
  for (const row of rows) {
    if (row.check === "artifact authorization") publicDetails[row.check] = row.detail
    if (row.check === "nonce binding") publicDetails[row.check] = "not established (run predates the persisted nonce); excluded claims=1"
    if (row.check === "invocation identity") {
      const exclusion = attestation.exclusions.find(item => item.check === row.check)
      publicDetails[row.check] = `invocation identity not unique (run predates unique invocation identities); identities=${exclusion && "identities" in exclusion ? exclusion.identities : 0}`
    }
    row.publicDetail = publicDetails[row.check] ?? row.publicDetail
  }
  if (retained) for (const row of rows.filter(row => ["tool chain", "SHA-256", "built verify()"].includes(row.check))) row.publicDetail ??= `${row.check}: ${row.ok ? "established" : "retained artifact proof failed"}; ${retained.category}`
  for (const row of rows) row.status = rowStatus(row)
  const exitCode = [6, 3, 4, 5].find(code => rows.some(row => rowStatus(row) === "FAIL" && row.code === code)) ?? 0
  return { rows, exitCode, attestation, exclusions: attestation.exclusions, usage: { steps: steps.length, cost, tokens, durationSeconds }, audit, ...(sync.stateSync ? { stateSync: sync.stateSync } : {}), ...(light ? { metrics } : {}) }
}

export function artifactTree(directory: string, prefix = ""): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const name = `${prefix}${entry.name}`
    return entry.isDirectory() ? artifactTree(join(directory, entry.name), `${name}/`) : [name]
  })
}

/** Project harness-chosen display fields at the sole output seam, after scoring and before any printer or file write.
 * Raw row details are never forwarded: unknown diagnostics become categories. Remaining chosen strings share bounded redaction;
 * this projection cannot alter verdicts, and no stdout, stderr, metrics or informational route bypasses it. */
export function publicOutput<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T
  if (Array.isArray(value)) return value.map(item => publicOutput(item)) as T
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), publicOutput(item)])) as T
  return value
}

/** Compose closed public rows from safe categories, never arbitrary tool, provider, shell or host-log text. */
export function publicRows(rows: Row[]): Row[] {
  return publicOutput(rows.map(row => ({ check: row.check, ok: row.ok, code: row.code, status: rowStatus(row),
    detail: row.publicDetail ?? (rowStatus(row) === "INFO" ? `${row.check}: informational observation; free text omitted`
      : publicCause(row.check, defaultPublicCategory(row))) })))
}

export function printSmokeResult(rows: Row[], exitCode: number) {
  console.log(`SMOKE_RESULT ${JSON.stringify(publicOutput({
    checks: publicRows(rows),
    passed: rows.filter(row => rowStatus(row) === "PASS").length, failed: rows.filter(row => rowStatus(row) === "FAIL").length,
    informational: rows.filter(row => rowStatus(row) === "INFO").length, total: rows.length, exitCode,
  }))}`)
}

if (import.meta.main) {
  const [fixture, owner, repo, pr, head, jsonl, hostlog, audit] = process.argv.slice(2)
  if (!audit) {
    console.error("Usage: check-review-artifacts.ts <fixture> <owner> <repo> <pr> <code_head> <jsonl> <hostlog> <gh-audit> --db PATH --bare PATH --branch NAME [--agent auto|light] [--model PROVIDER/MODEL[#VARIANT]] [--agent-model AGENT=PROVIDER/MODEL[#VARIANT]]... [--state-sync on|off] [--host v2] --plugin-state PATH [--intake url|branch|local] [--cross-repo true|false] [--historical-evidence]")
    printSmokeResult([{ check: "arguments", ok: false, code: 3, detail: "missing required arguments" }], 3)
    process.exit(3)
  }
  let argumentError = true
  try {
    const { values } = parseArgs({ args: process.argv.slice(10), options: {
      host: { type: "string", default: "v2" },
      agent: { type: "string", default: "auto" },
      model: { type: "string" },
      "agent-model": { type: "string", multiple: true },
      "state-sync": { type: "string" },
      "historical-evidence": { type: "boolean", default: false },
      "plugin-state": { type: "string" },
      db: { type: "string" },
      intake: { type: "string", default: "url" }, branch: { type: "string" }, bare: { type: "string" },
      "cross-repo": { type: "string", default: "false" },
    } })
    if (values.host !== "v2") throw new Error("--host must be v2; v1 is no longer supported")
    if (values.agent !== "auto" && values.agent !== "light") throw new Error("--agent must be auto or light")
    if (values.model !== undefined && !modelReference(values.model)) throw new Error("--model requires " + MODEL_REFERENCE_GRAMMAR)
    const agentModels: Record<string, string> = Object.create(null)
    for (const selection of values["agent-model"] ?? []) {
      const split = selection.indexOf("="), agent = selection.slice(0, split), model = selection.slice(split + 1)
      if (split < 1 || /[\s\x00-\x1f\x7f]/.test(selection) || !/^[a-z0-9-]+$/.test(agent) || !modelReference(model)) throw new Error("--agent-model requires agent=" + MODEL_REFERENCE_GRAMMAR + "; lowercase agent id")
      if (Object.hasOwn(agentModels, agent)) throw new Error(`duplicate --agent-model agent: ${agent}`)
      agentModels[agent] = model
    }
    if (values["state-sync"] !== undefined && !["on", "off"].includes(values["state-sync"])) throw new Error("--state-sync must be on or off")
    if (values.agent === "light" && values["state-sync"] === "on") throw new Error("--agent light requires --state-sync off")
    if (!["url", "branch", "local"].includes(values.intake)) throw new Error("--intake must be url, branch or local")
    if (!["true", "false"].includes(values["cross-repo"])) throw new Error("--cross-repo must be true or false")
    if (values.intake === "local" && values["cross-repo"] === "true") throw new Error("LOCAL intake cannot be cross-repository")
    argumentError = false
    const result = await checkReviewArtifacts({ fixture, owner, repo, pr, head, jsonl, hostlog, audit,
      agent: values.agent,
      model: values.model, agentModels,
      stateSync: values["state-sync"] as Inputs["stateSync"],
      historicalEvidence: values["historical-evidence"],
      pluginState: values["plugin-state"], db: values.db,
      intake: values.intake as Inputs["intake"], branch: values.branch, bare: values.bare, crossRepo: values["cross-repo"] === "true" })
    console.log("| Check | Result | Evidence |\n|---|---|---|")
    for (const row of publicRows(result.rows)) console.log(`| ${row.check} | ${rowStatus(row)} | ${row.detail.replaceAll("|", "\\|").replaceAll("\n", " <br> ")} |`)
    console.log(`Totals: ${result.rows.filter(row => rowStatus(row) === "PASS").length} PASS / ${result.rows.filter(row => rowStatus(row) === "FAIL").length} FAIL / ${result.rows.filter(row => rowStatus(row) === "INFO").length} INFO`)
    const usage = { ...result.usage, tokens: Object.fromEntries(Object.entries(result.usage.tokens).filter(([key]) => ["input", "output", "reasoning", "cache.read", "cache.write"].includes(key))) }
    console.log(`Usage (top-level step_finish events only; not child-session billing): ${JSON.stringify(publicOutput(usage))}`)
    if (values.agent === "light") {
      const work = dirname(fixture)
      const wall = json(read(join(work, "agent-wall-clock.json")))
      if (!nonnegative(wall.seconds)) throw new Error("invalid agent wall clock")
      const toolCounts: Record<string, number> = {}
      for (const [name, count] of Object.entries(result.metrics?.toolCallsByTool ?? {})) toolCounts[publicToolName(name)] = (toolCounts[publicToolName(name)] ?? 0) + count
      const metrics = publicOutput({ agent: "corvus-review-light", agentControlledWallClockSeconds: wall.seconds,
        ...(result.metrics ?? { childSessions: null, orchestratorTurns: null, toolCallsByTool: null }),
        measurementStatus: result.metrics ? "stopped-host tree measured" : "unavailable: see light metrics evidence row",
        toolCallsByTool: result.metrics ? toolCounts : null,
        localOnlyRows: publicRows(lightLocalOnlyRows(result.rows)),
        usageDisclosure: "Token/cost usage above is parent-only; session/tool counts cover the complete stopped-host tree." })
      writeFileSync(join(work, "light-metrics.json"), JSON.stringify(metrics, null, 2) + "\n")
      console.log(`Light metrics: ${JSON.stringify(metrics)}`)
    }
    const root = reviewRoot({ fixture, owner, repo, pr, head, intake: values.intake as Inputs["intake"], branch: values.branch })
    console.log(`Artifact tree: ${publicOutput({ files: artifactTree(join(fixture, root)).length }).files} retained files; paths omitted`)
    console.log(`Exit code: ${result.exitCode}`)
    printSmokeResult(result.rows, result.exitCode)
    process.exitCode = result.exitCode
  } catch (error) {
    const code = argumentError ? 3 : 5
    const detail = argumentError ? `invalid arguments; --host v2; --state-sync on|off; model ${MODEL_REFERENCE_GRAMMAR}` : "checker could not read evidence"
    console.error(publicOutput(`FAIL: ${detail}`))
    printSmokeResult([{ check: argumentError ? "arguments" : "checker", ok: false, code, detail, publicDetail: detail }], code)
    process.exitCode = code
  }
}
