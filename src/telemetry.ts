import { Buffer } from "node:buffer"
import { execFileSync } from "node:child_process"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, writeSync } from "node:fs"
import { basename, dirname, isAbsolute, join, normalize } from "node:path"
import { isDeepStrictEqual } from "node:util"

export const TELEMETRY_CALLERS = ["corvus", "corvus-auto"] as const
export type TelemetryCaller = (typeof TELEMETRY_CALLERS)[number]

export const TELEMETRY_OPS = ["record_gate", "record_anomaly", "record_run", "summarize"] as const
export type TelemetryOp = (typeof TELEMETRY_OPS)[number]

export const TELEMETRY_GATES = ["plan-review", "4b", "5a", "5b"] as const
export type TelemetryGate = (typeof TELEMETRY_GATES)[number]

export const TELEMETRY_VERDICTS = ["OK", "REJECT", "PASS", "FAIL", "NEEDS_IMPROVEMENT", "CRITICAL_ISSUES", "UNKNOWN"] as const
export type TelemetryVerdict = (typeof TELEMETRY_VERDICTS)[number]

export const TELEMETRY_EXECUTIONS = ["dispatched", "lightweight"] as const
export type TelemetryExecution = (typeof TELEMETRY_EXECUTIONS)[number]

export const TELEMETRY_REVIEW_MODES = ["cross-model", "same-model"] as const
export type TelemetryReviewMode = (typeof TELEMETRY_REVIEW_MODES)[number]

export const PLAN_REVIEW_CLASSES = [
  "orphaned-requirement",
  "unowned-surface",
  "wrong-reference",
  "sequencing-hazard",
  "unverifiable-done-when",
  "adr-contradiction",
] as const

export const OBJECTIVE_GATE_CLASSES = [
  "acceptance-gap",
  "regression",
  "test-failure",
  "contract-mismatch",
  "prose-drift",
  "evidence-gap",
  "security",
] as const

export const SUBJECTIVE_GATE_CLASSES = [
  "ux",
  "dx",
  "documentation",
  "architecture",
  "security",
] as const

export const TELEMETRY_FINDING_CLASSES = [
  ...PLAN_REVIEW_CLASSES,
  ...OBJECTIVE_GATE_CLASSES,
  "ux",
  "dx",
  "documentation",
  "architecture",
] as const
export type TelemetryFindingClass = (typeof TELEMETRY_FINDING_CLASSES)[number]

export const TELEMETRY_ANOMALY_KINDS = [
  "transport-empty",
  "transport-malformed",
  "transport-truncated",
  "missing-artifact",
  "cancelled-dispatch",
  "policy-violation",
] as const
export type TelemetryAnomalyKind = (typeof TELEMETRY_ANOMALY_KINDS)[number]

export const TELEMETRY_OUTCOMES = ["complete", "partial", "halted"] as const
export type TelemetryOutcome = (typeof TELEMETRY_OUTCOMES)[number]

export type PlanDepth = "quick" | "standard" | "deep"
export type PlanTests = "deferred" | "none"

export const TELEMETRY_TOOL_DESCRIPTION =
  "Append or summarize workflow telemetry in .corvus/tasks/<feature>/telemetry.jsonl next to an existing PLAN.md. Supply op and absolute planPath plus only that op's fields: record_gate(run_id, event_id, gate, iteration, verdict, optional phase/review_cycle/stalled/execution/review_mode/findings/failing_tasks), record_anomaly(run_id, event_id, kind, agent, recovered, optional phase), record_run(run_id, event_id, outcome, terminal_phase, tasks, phases), summarize(optional run_id). Reads Depth and Tests from PLAN.md, stamps ts/caller/schema_version, deduplicates retries, and never creates task directories. Callers: corvus, corvus-auto only."

export interface TelemetryFinding {
  readonly key: string
  readonly class: TelemetryFindingClass
  readonly blocking: boolean
}

interface TelemetryBaseRecord {
  readonly schema_version: 1
  readonly ts: string
  readonly caller: TelemetryCaller
  readonly feature: string
  readonly depth: PlanDepth | null
  readonly tests: PlanTests | null
  readonly run_id: string
  readonly event_id: string
}

export interface GateTelemetryRecord extends TelemetryBaseRecord {
  readonly type: "gate"
  readonly gate: TelemetryGate
  readonly phase: string | null
  readonly iteration: number
  readonly review_cycle: number | null
  readonly verdict: TelemetryVerdict
  readonly stalled: boolean
  readonly execution: TelemetryExecution
  readonly review_mode: TelemetryReviewMode | null
  readonly findings: readonly TelemetryFinding[]
  readonly findings_count: number
  readonly blocking_count: number
  readonly new_findings_count: number
  readonly failing_tasks: readonly string[]
}

export interface AnomalyTelemetryRecord extends TelemetryBaseRecord {
  readonly type: "anomaly"
  readonly kind: TelemetryAnomalyKind
  readonly phase: string | null
  readonly agent: string
  readonly recovered: boolean
}

export interface RunTelemetryRecord extends TelemetryBaseRecord {
  readonly type: "run"
  readonly outcome: TelemetryOutcome
  readonly terminal_phase: string
  readonly tasks: number
  readonly phases: number
}

export type TelemetryRecord = GateTelemetryRecord | AnomalyTelemetryRecord | RunTelemetryRecord

export interface TelemetryRunSummary {
  readonly run_id: string
  readonly status: TelemetryOutcome | "open"
  readonly terminal_phase: string | null
  readonly tasks: number | null
  readonly phases: number | null
  readonly gate_counts: Record<TelemetryGate, number>
  readonly lightweight_4b_count: number
  readonly new_findings_by_gate: Record<TelemetryGate, number>
  readonly blocking_findings_by_gate: Record<TelemetryGate, number>
  readonly anomalies_by_kind: Partial<Record<TelemetryAnomalyKind, number>>
  readonly events: number
}

export type TelemetryRejectionReason =
  | "caller-not-allowed"
  | "invalid-arguments"
  | "invalid-op"
  | "invalid-plan-path"
  | "invalid-workspace"
  | "invalid-field"
  | "invalid-verdict"
  | "invalid-class"
  | "invalid-execution"
  | "path-outside-root"
  | "plan-not-found"
  | "symlink-target"
  | "not-regular-file"
  | "hardlink-target"
  | "line-too-large"
  | "file-too-large"
  | "read-error"
  | "write-error"

export type TelemetryRejection = { readonly ok: false; readonly reason: TelemetryRejectionReason }

export type TelemetryWriteSuccess = {
  readonly ok: true
  readonly duplicate: boolean
  readonly path: string
  readonly feature: string
  readonly run_id: string
  readonly event_id: string
  readonly bytes: number
  readonly malformed_lines: number
  readonly new_findings_count?: number
  readonly summary?: TelemetryRunSummary
}

export type TelemetrySummarizeSuccess = {
  readonly ok: true
  readonly exists: boolean
  readonly path: string
  readonly feature: string
  readonly depth: PlanDepth | null
  readonly tests: PlanTests | null
  readonly runs: readonly TelemetryRunSummary[]
  readonly malformed_lines: number
}

export type TelemetryResult = TelemetryRejection | TelemetryWriteSuccess | TelemetrySummarizeSuccess

export interface TelemetryOptions {
  readonly directory: string
  readonly now?: () => Date
  readonly worktrees?: (dir: string) => readonly string[]
}

const MAX_FILE_BYTES = 1_048_576
const MAX_LINE_BYTES = 16_384
const MAX_PLAN_HEADER_BYTES = 65_536
const MAX_ITEMS = 100

const COMPONENT_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/
const RUN_ID_RE = /^[A-Za-z0-9._-]{1,64}$/
const EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,96}$/
const PHASE_RE = /^[A-Za-z0-9._-]{1,32}$/
const TASK_ID_RE = /^[A-Za-z0-9._-]{1,32}$/
const AGENT_RE = /^[a-z0-9-]{1,48}$/
const FINDING_KEY_RE = /^[A-Za-z0-9._:@/#-]{1,120}$/

const OP_KEYS: Record<TelemetryOp, ReadonlySet<string>> = {
  record_gate: new Set([
    "op", "planPath", "run_id", "event_id", "gate", "phase", "iteration",
    "review_cycle", "verdict", "stalled", "execution", "review_mode", "findings", "failing_tasks",
  ]),
  record_anomaly: new Set(["op", "planPath", "run_id", "event_id", "kind", "phase", "agent", "recovered"]),
  record_run: new Set(["op", "planPath", "run_id", "event_id", "outcome", "terminal_phase", "tasks", "phases"]),
  summarize: new Set(["op", "planPath", "run_id"]),
}

const GATE_VERDICTS: Record<TelemetryGate, ReadonlySet<TelemetryVerdict>> = {
  "plan-review": new Set(["OK", "REJECT", "UNKNOWN"]),
  "4b": new Set(["PASS", "FAIL", "UNKNOWN"]),
  "5a": new Set(["PASS", "FAIL", "UNKNOWN"]),
  "5b": new Set(["PASS", "NEEDS_IMPROVEMENT", "CRITICAL_ISSUES", "UNKNOWN"]),
}

const GATE_CLASSES: Record<TelemetryGate, ReadonlySet<string>> = {
  "plan-review": new Set<string>(PLAN_REVIEW_CLASSES),
  "4b": new Set<string>(OBJECTIVE_GATE_CLASSES),
  "5a": new Set<string>(OBJECTIVE_GATE_CLASSES),
  "5b": new Set<string>(SUBJECTIVE_GATE_CLASSES),
}

const CALLER_SET = new Set<string>(TELEMETRY_CALLERS)
const OP_SET = new Set<string>(TELEMETRY_OPS)
const GATE_SET = new Set<string>(TELEMETRY_GATES)
const EXECUTION_SET = new Set<string>(TELEMETRY_EXECUTIONS)
const REVIEW_MODE_SET = new Set<string>(TELEMETRY_REVIEW_MODES)
const ANOMALY_KIND_SET = new Set<string>(TELEMETRY_ANOMALY_KINDS)
const OUTCOME_SET = new Set<string>(TELEMETRY_OUTCOMES)

class TelemetryError extends Error {
  constructor(readonly reason: TelemetryRejectionReason) { super(reason) }
}

function fail(reason: TelemetryRejectionReason): never {
  throw new TelemetryError(reason)
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return (proto === Object.prototype || proto === null) && Object.getOwnPropertySymbols(value).length === 0
}

const copyPlainObject = (value: unknown): Record<string, unknown> => {
  if (!isPlainObject(value)) fail("invalid-arguments")
  const out: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (!desc || !("value" in desc)) fail("invalid-arguments")
    out[key] = desc.value
  }
  return out
}

const hasErrno = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code

/** Host ctx.agent is the sole caller oracle, checked before argument parsing or I/O. */
export function isTelemetryCallerAllowed(caller: unknown): caller is TelemetryCaller {
  return typeof caller === "string" && CALLER_SET.has(caller)
}

export function parsePlanMetadata(content: string): { depth: PlanDepth | null; tests: PlanTests | null } {
  let depth: PlanDepth | null = null
  let tests: PlanTests | null = null
  for (const rawLine of content.split(/\r?\n/)) {
    if (/^##\s+/.test(rawLine)) break
    const depthMatch = /^\*\*Depth\*\*:\s*(quick|standard|deep)(?:\b|$)/.exec(rawLine)
    if (depthMatch && depth === null) depth = depthMatch[1] as PlanDepth
    const testsMatch = /^\*\*Tests\*\*:\s*(deferred|none)(?:\b|$)/.exec(rawLine)
    if (testsMatch && tests === null) tests = testsMatch[1] as PlanTests
  }
  return { depth, tests }
}

function defaultWorktrees(dir: string): readonly string[] {
  const roots = new Set<string>([dir])
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    if (top) {
      try { roots.add(realpathSync(top)) } catch { /* ignore unreadable */ }
    }
  } catch { /* not a git repo */ }
  try {
    const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    })
    for (const line of out.split(/\r?\n/)) {
      if (!line.startsWith("worktree ")) continue
      const candidate = line.slice("worktree ".length).trim()
      if (!candidate) continue
      try { roots.add(realpathSync(candidate)) } catch { /* pruned or absent worktree */ }
    }
  } catch { /* not a git repo or git unavailable */ }
  return [...roots]
}

interface ResolvedPlan {
  readonly planPath: string
  readonly telemetryPath: string
  readonly feature: string
  readonly depth: PlanDepth | null
  readonly tests: PlanTests | null
}

function resolveAllowedRoots(options: TelemetryOptions): Set<string> {
  if (typeof options.directory !== "string" || !isAbsolute(options.directory)) fail("invalid-workspace")
  let sessionReal: string
  try {
    sessionReal = realpathSync(options.directory)
  } catch {
    fail("invalid-workspace")
  }
  const resolver = options.worktrees ?? defaultWorktrees
  const roots = new Set<string>([sessionReal])
  for (const root of resolver(sessionReal)) {
    if (typeof root !== "string" || !isAbsolute(root)) continue
    try { roots.add(realpathSync(root)) } catch { /* skip missing root */ }
  }
  return roots
}

function checkRealDirectory(path: string, notFoundReason: TelemetryRejectionReason): void {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if (hasErrno(error, "ENOENT") || hasErrno(error, "ENOTDIR")) fail(notFoundReason)
    fail("read-error")
  }
  if (stat.isSymbolicLink()) fail("symlink-target")
  if (!stat.isDirectory()) fail(notFoundReason)
}

function resolvePlanTarget(rawPlanPath: unknown, options: TelemetryOptions): ResolvedPlan {
  if (typeof rawPlanPath !== "string" || rawPlanPath.length === 0 || /[\0\r\n]/.test(rawPlanPath)) {
    fail("invalid-plan-path")
  }
  if (!isAbsolute(rawPlanPath)) fail("invalid-plan-path")
  const segments = rawPlanPath.split(/[\\/]+/)
  if (segments.includes("..")) fail("invalid-plan-path")

  const normalized = normalize(rawPlanPath)
  if (basename(normalized) !== "PLAN.md") fail("invalid-plan-path")

  const featureDir = dirname(normalized)
  const tasksDir = dirname(featureDir)
  const corvusDir = dirname(tasksDir)
  const repoCandidate = dirname(corvusDir)
  const feature = basename(featureDir)

  if (basename(tasksDir) !== "tasks" || basename(corvusDir) !== ".corvus" || !COMPONENT_RE.test(feature)) {
    fail("invalid-plan-path")
  }

  const allowedRoots = resolveAllowedRoots(options)
  let repoReal: string
  try {
    const stat = lstatSync(repoCandidate)
    if (stat.isSymbolicLink()) fail("symlink-target")
    if (!stat.isDirectory()) fail("path-outside-root")
    repoReal = realpathSync(repoCandidate)
  } catch (error) {
    if (error instanceof TelemetryError) throw error
    fail("path-outside-root")
  }
  if (!allowedRoots.has(repoReal)) fail("path-outside-root")

  const expectedCorvus = join(repoReal, ".corvus")
  const expectedTasks = join(expectedCorvus, "tasks")
  const expectedFeature = join(expectedTasks, feature)
  const expectedPlan = join(expectedFeature, "PLAN.md")

  checkRealDirectory(expectedCorvus, "plan-not-found")
  checkRealDirectory(expectedTasks, "plan-not-found")
  checkRealDirectory(expectedFeature, "plan-not-found")

  let planStat
  try {
    planStat = lstatSync(expectedPlan)
  } catch (error) {
    if (hasErrno(error, "ENOENT")) fail("plan-not-found")
    fail("read-error")
  }
  if (planStat.isSymbolicLink()) fail("symlink-target")
  if (!planStat.isFile()) fail("not-regular-file")
  if (realpathSync(expectedFeature) !== expectedFeature || realpathSync(expectedPlan) !== expectedPlan) {
    fail("symlink-target")
  }

  let planContent: string
  try {
    const fd = openSync(expectedPlan, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const fdStat = fstatSync(fd)
      if (!fdStat.isFile()) fail("not-regular-file")
      const length = Math.min(fdStat.size, MAX_PLAN_HEADER_BYTES)
      const buf = Buffer.alloc(length)
      let offset = 0
      while (offset < length) {
        const bytesRead = readSync(fd, buf, offset, length - offset, offset)
        if (bytesRead <= 0) break
        offset += bytesRead
      }
      planContent = buf.subarray(0, offset).toString("utf8")
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    if (error instanceof TelemetryError) throw error
    if (hasErrno(error, "ELOOP")) fail("symlink-target")
    fail("read-error")
  }

  const { depth, tests } = parsePlanMetadata(planContent)
  return {
    planPath: expectedPlan,
    telemetryPath: join(expectedFeature, "telemetry.jsonl"),
    feature,
    depth,
    tests,
  }
}

function requireRegex(value: unknown, pattern: RegExp, reason: TelemetryRejectionReason = "invalid-field"): string {
  if (typeof value !== "string" || !pattern.test(value)) fail(reason)
  return value
}

function optionalPhase(value: unknown): string | null {
  if (value === undefined || value === null) return null
  return requireRegex(value, PHASE_RE)
}

function requirePositiveInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) fail("invalid-field")
  return value
}

function requireNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) fail("invalid-field")
  return value
}

function parseFindings(value: unknown, gate: TelemetryGate): TelemetryFinding[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_ITEMS) fail("invalid-field")
  const allowedClasses = GATE_CLASSES[gate]
  return value.map((item): TelemetryFinding => {
    const obj = copyPlainObject(item)
    const keys = Object.keys(obj)
    if (keys.length !== 3 || !keys.includes("key") || !keys.includes("class") || !keys.includes("blocking")) {
      fail("invalid-field")
    }
    const key = requireRegex(obj.key, FINDING_KEY_RE)
    if (typeof obj.class !== "string" || !allowedClasses.has(obj.class)) fail("invalid-class")
    if (typeof obj.blocking !== "boolean") fail("invalid-field")
    return { key, class: obj.class as TelemetryFindingClass, blocking: obj.blocking }
  })
}

function parseTaskIds(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_ITEMS) fail("invalid-field")
  return value.map((item) => requireRegex(item, TASK_ID_RE))
}

function rejectUnknownKeys(args: Record<string, unknown>, op: TelemetryOp): void {
  const allowed = OP_KEYS[op]
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) fail("invalid-arguments")
  }
}

function isStoredRecord(value: unknown): value is TelemetryRecord {
  if (!isPlainObject(value)) return false
  if (value.schema_version !== 1 || typeof value.ts !== "string") return false
  if (typeof value.run_id !== "string" || typeof value.event_id !== "string") return false
  if (value.type === "gate") {
    return typeof value.gate === "string" && GATE_SET.has(value.gate) && typeof value.verdict === "string"
  }
  if (value.type === "anomaly") {
    return typeof value.kind === "string" && ANOMALY_KIND_SET.has(value.kind)
  }
  if (value.type === "run") {
    return typeof value.outcome === "string" && OUTCOME_SET.has(value.outcome)
  }
  return false
}

export function parseTelemetryJsonl(text: string): { records: TelemetryRecord[]; malformedLines: number } {
  const records: TelemetryRecord[] = []
  let malformedLines = 0
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (line === "") continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isStoredRecord(parsed)) {
        records.push(parsed)
      } else {
        malformedLines += 1
      }
    } catch {
      malformedLines += 1
    }
  }
  return { records, malformedLines }
}

const emptyGateMap = (): Record<TelemetryGate, number> => ({ "plan-review": 0, "4b": 0, "5a": 0, "5b": 0 })

export function summarizeRunRecords(runId: string, records: readonly TelemetryRecord[]): TelemetryRunSummary {
  const gateCounts = emptyGateMap()
  const newFindingsByGate = emptyGateMap()
  const blockingFindingsByGate = emptyGateMap()
  const anomaliesByKind: Partial<Record<TelemetryAnomalyKind, number>> = {}
  const seenKeys = new Set<string>()
  let lightweight4bCount = 0
  let status: TelemetryOutcome | "open" = "open"
  let terminalPhase: string | null = null
  let tasks: number | null = null
  let phases: number | null = null

  for (const record of records) {
    switch (record.type) {
      case "gate": {
        gateCounts[record.gate] += 1
        if (record.gate === "4b" && record.execution === "lightweight") lightweight4bCount += 1
        const findings = Array.isArray(record.findings) ? record.findings : []
        let newCount = 0
        let blockingCount = 0
        for (const finding of findings) {
          if (finding.blocking) blockingCount += 1
          if (!seenKeys.has(finding.key)) {
            seenKeys.add(finding.key)
            newCount += 1
          }
        }
        newFindingsByGate[record.gate] += newCount
        blockingFindingsByGate[record.gate] += blockingCount
        break
      }
      case "anomaly": {
        anomaliesByKind[record.kind] = (anomaliesByKind[record.kind] ?? 0) + 1
        break
      }
      case "run": {
        status = record.outcome
        terminalPhase = record.terminal_phase
        tasks = record.tasks
        phases = record.phases
        break
      }
      default: {
        const _exhaustive: never = record
        throw new Error(`Unexpected record: ${String(_exhaustive)}`)
      }
    }
  }

  return {
    run_id: runId,
    status,
    terminal_phase: terminalPhase,
    tasks,
    phases,
    gate_counts: gateCounts,
    lightweight_4b_count: lightweight4bCount,
    new_findings_by_gate: newFindingsByGate,
    blocking_findings_by_gate: blockingFindingsByGate,
    anomalies_by_kind: anomaliesByKind,
    events: records.length,
  }
}

export function summarizeTelemetryRecords(
  records: readonly TelemetryRecord[],
  runIdFilter?: string,
): TelemetryRunSummary[] {
  const grouped = new Map<string, TelemetryRecord[]>()
  for (const record of records) {
    if (runIdFilter !== undefined && record.run_id !== runIdFilter) continue
    const list = grouped.get(record.run_id)
    if (list) list.push(record)
    else grouped.set(record.run_id, [record])
  }
  return [...grouped.entries()].map(([runId, runRecords]) => summarizeRunRecords(runId, runRecords))
}

function stripTransientFields(record: TelemetryRecord): Record<string, unknown> {
  if (record.type === "gate") {
    const { ts: _ts, event_id: _eventId, new_findings_count: _newCount, ...rest } = record
    return rest
  }
  const { ts: _ts, event_id: _eventId, ...rest } = record
  return rest
}

function findDuplicateRecord(existing: readonly TelemetryRecord[], candidate: TelemetryRecord): TelemetryRecord | null {
  for (const record of existing) {
    if (record.event_id === candidate.event_id && record.run_id === candidate.run_id && record.type === candidate.type) {
      return record
    }
  }
  const last = existing[existing.length - 1]
  if (last && isDeepStrictEqual(stripTransientFields(last), stripTransientFields(candidate))) {
    return last
  }
  return null
}

function readFdAll(fd: number, size: number): Buffer {
  const buf = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const n = readSync(fd, buf, offset, size - offset, offset)
    if (n <= 0) break
    offset += n
  }
  return buf.subarray(0, offset)
}

function writeAll(fd: number, payload: Buffer): void {
  let written = 0
  while (written < payload.length) {
    const n = writeSync(fd, payload, written, payload.length - written)
    if (n <= 0) fail("write-error")
    written += n
  }
}

function appendRecord(
  resolved: ResolvedPlan,
  buildRecord: (existing: readonly TelemetryRecord[]) => TelemetryRecord,
  includeSummary: boolean,
): TelemetryWriteSuccess {
  let fd: number
  try {
    fd = openSync(
      resolved.telemetryPath,
      constants.O_CREAT | constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW,
      0o644,
    )
  } catch (error) {
    if (hasErrno(error, "ELOOP")) fail("symlink-target")
    fail("write-error")
  }

  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) fail("not-regular-file")
    if (stat.nlink !== 1) fail("hardlink-target")
    if (stat.size > MAX_FILE_BYTES) fail("file-too-large")

    const existingBytes = stat.size > 0 ? readFdAll(fd, stat.size) : Buffer.alloc(0)
    const { records, malformedLines } = parseTelemetryJsonl(existingBytes.toString("utf8"))
    const record = buildRecord(records)
    const matched = findDuplicateRecord(records, record)

    if (matched) {
      return {
        ok: true,
        duplicate: true,
        path: resolved.telemetryPath,
        feature: resolved.feature,
        run_id: matched.run_id,
        event_id: matched.event_id,
        bytes: 0,
        malformed_lines: malformedLines,
        ...(matched.type === "gate" ? { new_findings_count: matched.new_findings_count } : {}),
        ...(includeSummary ? { summary: summarizeRunRecords(matched.run_id, records.filter(r => r.run_id === matched.run_id)) } : {}),
      }
    }

    const line = `${JSON.stringify(record)}\n`
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) fail("line-too-large")

    const needsLeadingNewline = existingBytes.length > 0 && existingBytes[existingBytes.length - 1] !== 0x0a
    const payload = Buffer.from(needsLeadingNewline ? `\n${line}` : line, "utf8")
    if (stat.size + payload.length > MAX_FILE_BYTES) fail("file-too-large")

    writeAll(fd, payload)

    const updated = [...records, record]
    return {
      ok: true,
      duplicate: false,
      path: resolved.telemetryPath,
      feature: resolved.feature,
      run_id: record.run_id,
      event_id: record.event_id,
      bytes: payload.length,
      malformed_lines: malformedLines,
      ...(record.type === "gate" ? { new_findings_count: record.new_findings_count } : {}),
      ...(includeSummary ? { summary: summarizeRunRecords(record.run_id, updated.filter(r => r.run_id === record.run_id)) } : {}),
    }
  } catch (error) {
    if (error instanceof TelemetryError) throw error
    fail("write-error")
  } finally {
    closeSync(fd)
  }
}

interface ValidatedGateArgs {
  readonly run_id: string
  readonly event_id: string
  readonly gate: TelemetryGate
  readonly phase: string | null
  readonly iteration: number
  readonly review_cycle: number | null
  readonly verdict: TelemetryVerdict
  readonly stalled: boolean
  readonly execution: TelemetryExecution
  readonly review_mode: TelemetryReviewMode | null
  readonly findings: readonly TelemetryFinding[]
  readonly failing_tasks: readonly string[]
}

function validateGateArgs(args: Record<string, unknown>): ValidatedGateArgs {
  const run_id = requireRegex(args.run_id, RUN_ID_RE)
  const event_id = requireRegex(args.event_id, EVENT_ID_RE)
  if (typeof args.gate !== "string" || !GATE_SET.has(args.gate)) fail("invalid-field")
  const gate = args.gate as TelemetryGate

  const iteration = requirePositiveInt(args.iteration)
  if (typeof args.verdict !== "string" || !GATE_VERDICTS[gate].has(args.verdict as TelemetryVerdict)) {
    fail("invalid-verdict")
  }
  const verdict = args.verdict as TelemetryVerdict

  const phase = optionalPhase(args.phase)
  if (gate === "4b" && phase === null) fail("invalid-field")
  if (gate !== "4b" && phase !== null) fail("invalid-field")

  let review_cycle: number | null = null
  let review_mode: TelemetryReviewMode | null = null
  let stalled = false
  let execution: TelemetryExecution = "dispatched"

  if (gate === "plan-review") {
    review_cycle = requirePositiveInt(args.review_cycle)
    if (typeof args.review_mode !== "string" || !REVIEW_MODE_SET.has(args.review_mode)) fail("invalid-field")
    review_mode = args.review_mode as TelemetryReviewMode
    if (args.stalled !== undefined) {
      if (typeof args.stalled !== "boolean") fail("invalid-field")
      if (args.stalled && verdict !== "REJECT") fail("invalid-field")
      stalled = args.stalled
    }
    if (args.execution !== undefined && args.execution !== "dispatched") fail("invalid-execution")
    if (args.failing_tasks !== undefined) fail("invalid-field")
  } else {
    if (args.review_cycle !== undefined || args.review_mode !== undefined || args.stalled !== undefined) {
      fail("invalid-field")
    }
    if (gate === "4b") {
      if (typeof args.execution !== "string" || !EXECUTION_SET.has(args.execution)) fail("invalid-execution")
      execution = args.execution as TelemetryExecution
    } else if (args.execution !== undefined) {
      if (args.execution !== "dispatched") fail("invalid-execution")
      execution = "dispatched"
    }
  }

  const findings = parseFindings(args.findings, gate)
  const failing_tasks = gate === "plan-review" ? [] : parseTaskIds(args.failing_tasks)

  if (gate === "plan-review" && verdict === "OK" && findings.length > 0) fail("invalid-field")
  if (gate === "4b" && execution === "lightweight") {
    if (verdict !== "PASS" || iteration !== 1 || findings.length > 0 || failing_tasks.length > 0) {
      fail("invalid-execution")
    }
  }
  if (gate === "5b" && (verdict === "PASS" || verdict === "NEEDS_IMPROVEMENT")) {
    if (findings.some(f => f.blocking)) fail("invalid-field")
  }

  return { run_id, event_id, gate, phase, iteration, review_cycle, verdict, stalled, execution, review_mode, findings, failing_tasks }
}

function finalizeGateRecord(
  validated: ValidatedGateArgs,
  resolved: ResolvedPlan,
  caller: TelemetryCaller,
  ts: string,
  existing: readonly TelemetryRecord[],
): GateTelemetryRecord {
  const priorKeys = new Set<string>()
  for (const record of existing) {
    if (record.type === "gate" && record.run_id === validated.run_id) {
      for (const finding of record.findings) priorKeys.add(finding.key)
    }
  }
  const newKeys = new Set<string>()
  let blockingCount = 0
  for (const finding of validated.findings) {
    if (finding.blocking) blockingCount += 1
    if (!priorKeys.has(finding.key)) newKeys.add(finding.key)
  }

  return {
    schema_version: 1,
    ts,
    caller,
    type: "gate",
    feature: resolved.feature,
    depth: resolved.depth,
    tests: resolved.tests,
    run_id: validated.run_id,
    event_id: validated.event_id,
    gate: validated.gate,
    phase: validated.phase,
    iteration: validated.iteration,
    review_cycle: validated.review_cycle,
    verdict: validated.verdict,
    stalled: validated.stalled,
    execution: validated.execution,
    review_mode: validated.review_mode,
    findings: validated.findings,
    findings_count: validated.findings.length,
    blocking_count: blockingCount,
    new_findings_count: newKeys.size,
    failing_tasks: validated.failing_tasks,
  }
}

interface ValidatedAnomalyArgs {
  readonly run_id: string
  readonly event_id: string
  readonly kind: TelemetryAnomalyKind
  readonly phase: string | null
  readonly agent: string
  readonly recovered: boolean
}

function validateAnomalyArgs(args: Record<string, unknown>): ValidatedAnomalyArgs {
  const run_id = requireRegex(args.run_id, RUN_ID_RE)
  const event_id = requireRegex(args.event_id, EVENT_ID_RE)
  if (typeof args.kind !== "string" || !ANOMALY_KIND_SET.has(args.kind)) fail("invalid-field")
  const kind = args.kind as TelemetryAnomalyKind
  const phase = optionalPhase(args.phase)
  const agent = requireRegex(args.agent, AGENT_RE)
  if (typeof args.recovered !== "boolean") fail("invalid-field")
  return { run_id, event_id, kind, phase, agent, recovered: args.recovered }
}

interface ValidatedRunArgs {
  readonly run_id: string
  readonly event_id: string
  readonly outcome: TelemetryOutcome
  readonly terminal_phase: string
  readonly tasks: number
  readonly phases: number
}

function validateRunArgs(args: Record<string, unknown>): ValidatedRunArgs {
  const run_id = requireRegex(args.run_id, RUN_ID_RE)
  const event_id = requireRegex(args.event_id, EVENT_ID_RE)
  if (typeof args.outcome !== "string" || !OUTCOME_SET.has(args.outcome)) fail("invalid-field")
  const outcome = args.outcome as TelemetryOutcome
  const terminal_phase = requireRegex(args.terminal_phase, PHASE_RE)
  const tasks = requireNonNegativeInt(args.tasks)
  const phases = requireNonNegativeInt(args.phases)
  return { run_id, event_id, outcome, terminal_phase, tasks, phases }
}

function handleSummarize(runIdFilter: string | undefined, resolved: ResolvedPlan): TelemetrySummarizeSuccess {
  let fd: number
  try {
    fd = openSync(resolved.telemetryPath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if (hasErrno(error, "ENOENT")) {
      return {
        ok: true,
        exists: false,
        path: resolved.telemetryPath,
        feature: resolved.feature,
        depth: resolved.depth,
        tests: resolved.tests,
        runs: [],
        malformed_lines: 0,
      }
    }
    if (hasErrno(error, "ELOOP")) fail("symlink-target")
    fail("read-error")
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) fail("not-regular-file")
    if (stat.nlink !== 1) fail("hardlink-target")
    if (stat.size > MAX_FILE_BYTES) fail("file-too-large")
    const content = stat.size > 0 ? readFdAll(fd, stat.size).toString("utf8") : ""
    const { records, malformedLines } = parseTelemetryJsonl(content)
    return {
      ok: true,
      exists: true,
      path: resolved.telemetryPath,
      feature: resolved.feature,
      depth: resolved.depth,
      tests: resolved.tests,
      runs: summarizeTelemetryRecords(records, runIdFilter),
      malformed_lines: malformedLines,
    }
  } catch (error) {
    if (error instanceof TelemetryError) throw error
    fail("read-error")
  } finally {
    closeSync(fd)
  }
}

export function executeTelemetry(rawArgs: unknown, caller: unknown, options: TelemetryOptions): TelemetryResult {
  if (!isTelemetryCallerAllowed(caller)) return { ok: false, reason: "caller-not-allowed" }
  try {
    const args = copyPlainObject(rawArgs)
    if (typeof args.op !== "string" || !OP_SET.has(args.op)) fail("invalid-op")
    const op = args.op as TelemetryOp
    rejectUnknownKeys(args, op)

    const ts = (options.now ?? (() => new Date()))().toISOString()

    switch (op) {
      case "record_gate": {
        const validated = validateGateArgs(args)
        const resolved = resolvePlanTarget(args.planPath, options)
        return appendRecord(resolved, (existing) => finalizeGateRecord(validated, resolved, caller, ts, existing), false)
      }
      case "record_anomaly": {
        const validated = validateAnomalyArgs(args)
        const resolved = resolvePlanTarget(args.planPath, options)
        return appendRecord(resolved, () => ({
          schema_version: 1,
          ts,
          caller,
          type: "anomaly",
          feature: resolved.feature,
          depth: resolved.depth,
          tests: resolved.tests,
          ...validated,
        }), false)
      }
      case "record_run": {
        const validated = validateRunArgs(args)
        const resolved = resolvePlanTarget(args.planPath, options)
        return appendRecord(resolved, () => ({
          schema_version: 1,
          ts,
          caller,
          type: "run",
          feature: resolved.feature,
          depth: resolved.depth,
          tests: resolved.tests,
          ...validated,
        }), true)
      }
      case "summarize": {
        const runIdFilter = args.run_id === undefined ? undefined : requireRegex(args.run_id, RUN_ID_RE)
        const resolved = resolvePlanTarget(args.planPath, options)
        return handleSummarize(runIdFilter, resolved)
      }
      default: {
        const _exhaustive: never = op
        throw new Error(`Unexpected op: ${String(_exhaustive)}`)
      }
    }
  } catch (error) {
    if (error instanceof TelemetryError) return { ok: false, reason: error.reason }
    return { ok: false, reason: "write-error" }
  }
}

export function createTelemetryExecutor(options: TelemetryOptions): (args: unknown, caller: unknown) => string {
  return (args, caller) => JSON.stringify(executeTelemetry(args, caller, options))
}
