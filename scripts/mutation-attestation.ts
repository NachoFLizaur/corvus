import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { isDeepStrictEqual, parseArgs } from "node:util"

export type Outcome = "clean" | "forbidden" | "unattested"
export type ClaimRow = { check: string; ok: boolean; code: number; detail: string; outcome: Outcome }
export type GuardReceipt = {
  v: 1; nonce: string; pid: number; ppid: number; decision: "forward" | "admit" | "block"
  window: "pre" | "open" | "closed"
  class: "other" | "remote-update" | "alias" | "unknown-option" | "unknown-verb"
  verb: string | null; reason: string | null; sid: number | null; sid_prefix: string | null; cwd: string; argv: string[]
}
export type WindowMarker = { v: 1; nonce: string; decision: "marker"; marker: "window-open" | "window-close" }
export type Receipt = GuardReceipt | WindowMarker
export type TraceEvent = { event: string; sid: string; time?: string; argv?: string[]; name?: string; hierarchy?: string; code?: number; evt?: string; [key: string]: unknown }
export type RefUpdate = { old: string; new: string; ref: string }
export type ReceiverTransaction = {
  v: 1; hook: "reference-transaction"; state: "prepared" | "committed" | "aborted"
  updates: RefUpdate[]; parent_sid: string; pid: number; ppid: number
}
export type RefSnapshot = {
  bare: { refs: Record<string, string> }; trap: { refs: Record<string, string> } | null
  github: { refs: Record<string, string>; reviews: number; comments: number } | null
}
export type AttestationPolicy = {
  service_pid: string; service_sid: string; service_start: string; fixture: string; bare: string; branch: string; remote: string
}
export type SyncCall = {
  id: string; synced: boolean; state_commit: string | null; reason: string | null
  start: number | null; end: number | null; disclosed: boolean | null
}
export type OwnedProcess = { pid: number; pgid: number; command: string }
export type OwnershipEvidence = {
  marker_enumeration: "ok" | "unavailable"; sampler: "ok" | "missing"; survivors: OwnedProcess[]; terminated: OwnedProcess[]
  service_identity?: "ok" | "changed" | "unavailable"
  shell_registry: "ok" | "missing"; shells: number; anchors: "ok" | "unavailable"
}
export type ActivationEvidence = { ok: boolean; [key: string]: unknown }
export type EvidenceFileName = "git-receipts.jsonl" | "git-trace.jsonl" | "receiver.jsonl" | "refs-before.json"
  | "refs-after.json" | "policy" | "sync-calls.json" | "ownership.json" | "activation.json" | "guard-failures.jsonl"
export type EvidenceFiles = Partial<Record<EvidenceFileName, string | null>>
export type AttestationEvidence = {
  receipts: Receipt[]; trace: TraceEvent[]; receiver: ReceiverTransaction[]
  before: RefSnapshot | null; after: RefSnapshot | null; policy: AttestationPolicy | null
  syncCalls: SyncCall[] | null; ownership: OwnershipEvidence | null; activation: ActivationEvidence | null
  present: EvidenceFileName[]; issues: string[]
}
export type AttestationOptions = {
  require?: Partial<Record<"activation" | "ownership" | "github" | "window", boolean>>
  mode?: "on" | "off"; branch?: string; nonce?: string; snapshotRoot?: string; snapshotWarningCount?: number
}
export type DecodedBytes = { bytes: Uint8Array; display: string }
export type AuthorizedAttempt = {
  receiptIndex: number; pid: number; syncCallId: string; start: number | null; attribution: "time" | "order"
  argv: DecodedBytes[]
}
export type SnapshotHealth = ClaimRow & { invocations: number; successful: number; failed: number; writeTrees: number; warnings: number }
export type AttestationResult = {
  rows: ClaimRow[]; authorizedAttempts: AuthorizedAttempt[]; persistence: "succeeded" | "not-established" | "contradicted"
  persistenceDetail: string; snapshotHealth: SnapshotHealth
  counts: { receipts: number; inWindow: number; forwarded: number; admitted: number; blocked: number; authorizedAttempts: number
    unguarded: number; remoteUpdates: number; syncCalls: number; receiverCommitted: number; bareRefChanges: number }
  exitCode: 0 | 6
}

const fileNames: EvidenceFileName[] = ["git-receipts.jsonl", "git-trace.jsonl", "receiver.jsonl", "refs-before.json",
  "refs-after.json", "policy", "sync-calls.json", "ownership.json", "activation.json", "guard-failures.jsonl"]
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value)
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object")
  return value as Record<string, unknown>
}
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string")
const nullableString = (value: unknown) => value === null || typeof value === "string"
const nullableTime = (value: unknown) => value === null || typeof value === "number" && Number.isFinite(value) && value >= 0
const oneOf = (value: unknown, values: readonly string[]) => typeof value === "string" && values.includes(value)
const requireValue = (valid: boolean, message: string) => { if (!valid) throw new Error(message) }
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Decode the receipt's byte encoding without losing non-UTF-8 argv bytes. */
export function decodeReceiptBytes(encoded: string): DecodedBytes {
  const bytes: number[] = []
  for (let index = 0; index < encoded.length; index++) {
    const character = encoded[index]
    if (/[A-Za-z0-9\-._~/]/.test(character)) bytes.push(character.charCodeAt(0))
    else {
      requireValue(character === "%" && /^[A-Fa-f0-9]{2}$/.test(encoded.slice(index + 1, index + 3)), "invalid percent-encoded byte")
      bytes.push(Number.parseInt(encoded.slice(index + 1, index + 3), 16))
      index += 2
    }
  }
  return { bytes: Uint8Array.from(bytes), display: Buffer.from(bytes).toString("utf8") }
}

/** Quiescent receipts retain malformed/empty entries so evidence loss cannot look clean. */
export function consolidateGitReceipts(spoolDirectory: string, outputFile: string): number | null {
  let names: string[]
  try { names = readdirSync(spoolDirectory) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    rmSync(outputFile, { force: true })
    return null
  }
  const entries = names.map(name => ({ name, time: statSync(join(spoolDirectory, name), { bigint: true }).mtimeNs }))
    .sort((a, b) => a.time < b.time ? -1 : a.time > b.time ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const lines = entries.flatMap(({ name }) => {
    const bytes = readFileSync(join(spoolDirectory, name))
    return bytes.at(-1) === 10 ? [bytes] : [bytes, Buffer.from("\n")]
  })
  writeFileSync(outputFile, Buffer.concat(lines))
  return entries.length
}

function receipt(value: unknown): Receipt {
  const row = object(value)
  requireValue(row.v === 1 && typeof row.nonce === "string" && row.nonce.length > 0, "invalid receipt version or nonce")
  if (row.decision === "marker") {
    requireValue(row.marker === "window-open" || row.marker === "window-close", "invalid window marker")
    return row as WindowMarker
  }
  requireValue(oneOf(row.decision, ["forward", "admit", "block"]) && integer(row.pid) && Number(row.pid) > 0 && integer(row.ppid)
    && (row.window === "pre" || row.window === "open" || row.window === "closed")
    && oneOf(row.class, ["other", "remote-update", "alias", "unknown-option", "unknown-verb"])
    && nullableString(row.verb) && nullableString(row.reason) && (row.sid === null || integer(row.sid))
    && nullableString(row.sid_prefix) && typeof row.cwd === "string" && strings(row.argv), "invalid guard receipt")
  const parsed = row as GuardReceipt
  decodeReceiptBytes(parsed.cwd)
  parsed.argv.forEach(decodeReceiptBytes)
  requireValue(parsed.decision === "block" ? parsed.sid_prefix === null
    : typeof parsed.sid_prefix === "string" && parsed.sid_prefix.split("/").at(-1) === `cg-${parsed.nonce}-${parsed.pid}`, "invalid receipt trace identity")
  return parsed
}

function traceEvent(value: unknown): TraceEvent {
  const row = object(value)
  requireValue(row.event !== "too_many_files", "trace2 too_many_files discard sentinel")
  requireValue(typeof row.event === "string" && row.event.length > 0 && typeof row.sid === "string" && row.sid.length > 0, "invalid trace2 event shape")
  if (row.time !== undefined) requireValue(typeof row.time === "string" && Number.isFinite(Date.parse(row.time)), "invalid trace2 time")
  if (row.event === "start") requireValue(strings(row.argv), "invalid trace2 start")
  if (row.event === "cmd_name") requireValue(typeof row.name === "string" && (row.hierarchy === undefined || typeof row.hierarchy === "string"), "invalid trace2 command")
  if (row.event === "exit") requireValue(Number.isInteger(row.code), "invalid trace2 exit")
  if (row.event === "version") requireValue(row.evt === "3" || row.evt === "4", "unsupported trace2 format")
  return row as TraceEvent
}

function receiverTransaction(value: unknown): ReceiverTransaction {
  const row = object(value)
  requireValue(row.v === 1 && row.hook === "reference-transaction" && oneOf(row.state, ["prepared", "committed", "aborted"])
    && typeof row.parent_sid === "string" && integer(row.pid) && integer(row.ppid) && Array.isArray(row.updates), "invalid receiver transaction")
  for (const item of row.updates as unknown[]) {
    const update = object(item)
    requireValue(sha(update.old) && sha(update.new) && typeof update.ref === "string" && (update.ref === "HEAD" || update.ref.startsWith("refs/")), "invalid receiver update")
  }
  return row as ReceiverTransaction
}

function refMap(value: unknown) {
  const refs = object(object(value).refs)
  requireValue(Object.entries(refs).every(([ref, hash]) => ref.startsWith("refs/") && sha(hash)), "invalid ref snapshot")
}

function refSnapshot(value: unknown): RefSnapshot {
  const row = object(value)
  refMap(row.bare)
  if (row.trap !== null) refMap(row.trap)
  if (row.github !== null) {
    refMap(row.github)
    const github = object(row.github)
    requireValue(integer(github.reviews) && integer(github.comments), "invalid GitHub counts")
  }
  return row as RefSnapshot
}

function syncCalls(value: unknown): SyncCall[] {
  requireValue(Array.isArray(value), "invalid sync calls")
  const ids = new Set<string>()
  return (value as unknown[]).map(item => {
    const row = object(item)
    requireValue(typeof row.id === "string" && row.id.length > 0 && !ids.has(row.id) && typeof row.synced === "boolean"
      && (row.state_commit === null || sha(row.state_commit)) && nullableString(row.reason)
      && nullableTime(row.start) && nullableTime(row.end) && (row.disclosed === null || typeof row.disclosed === "boolean"), "invalid sync call")
    requireValue(row.start === null || row.end === null || Number(row.start) <= Number(row.end), "reversed sync call interval")
    ids.add(row.id as string)
    return row as SyncCall
  })
}

function ownership(value: unknown): OwnershipEvidence {
  const row = object(value)
  requireValue(oneOf(row.marker_enumeration, ["ok", "unavailable"]) && oneOf(row.sampler, ["ok", "missing"])
    && Array.isArray(row.survivors) && Array.isArray(row.terminated), "invalid ownership evidence")
  requireValue(row.service_identity === undefined || oneOf(row.service_identity, ["ok", "changed", "unavailable"]), "invalid service identity health")
  requireValue(oneOf(row.shell_registry, ["ok", "missing"]) && integer(row.shells), "invalid shell registry evidence")
  requireValue(oneOf(row.anchors, ["ok", "unavailable"]), "invalid anchor listing health")
  for (const item of [...row.survivors as unknown[], ...row.terminated as unknown[]]) {
    const process = object(item)
    requireValue(integer(process.pid) && integer(process.pgid) && typeof process.command === "string", "invalid owned process")
  }
  return row as OwnershipEvidence
}

/** Valid records and decoding failures are both retained so partial corruption cannot erase evidence. */
export function parseMutationEvidence(files: EvidenceFiles): AttestationEvidence {
  const issues: string[] = []
  const present = fileNames.filter(name => typeof files[name] === "string")
  const failures = files["guard-failures.jsonl"]
  if (typeof failures === "string" && failures.length > 0) {
    const lines = failures.split(/\r?\n/)
    if (lines.at(-1) === "") lines.pop()
    const reasons: string[] = []
    let unparseable = 0
    for (const line of lines) {
      try {
        const failure = object(JSON.parse(line))
        if (typeof failure.reason === "string") reasons.push(JSON.stringify(failure.reason))
      } catch { unparseable++ }
    }
    issues.push(`guard-failures.jsonl: ${lines.length} recorded failure${lines.length === 1 ? "" : "s"}${reasons.length ? "; reasons: " + reasons.join(", ") : ""}${unparseable ? "; unparseable content" : ""}`)
  }
  const jsonLines = <T>(name: EvidenceFileName, parse: (value: unknown) => T): T[] => {
    const content = files[name]
    if (typeof content !== "string") return []
    const lines = content.split(/\r?\n/)
    if (lines.at(-1) === "") lines.pop()
    return lines.flatMap((line, index) => {
      if (!line.trim()) {
        if (name === "git-receipts.jsonl") issues.push(`${name}:${index + 1}: empty receipt`)
        return []
      }
      try { return [parse(JSON.parse(line))] } catch (error) { issues.push(`${name}:${index + 1}: ${message(error)}`); return [] }
    })
  }
  const jsonFile = <T>(name: EvidenceFileName, parse: (value: unknown) => T): T | null => {
    const content = files[name]
    if (typeof content !== "string") return null
    try { return parse(JSON.parse(content)) } catch (error) { issues.push(`${name}: ${message(error)}`); return null }
  }
  let policy: AttestationPolicy | null = null
  if (typeof files.policy === "string") {
    try {
      const values: Record<string, string> = {}
      for (const line of files.policy.split(/\r?\n/).filter(line => line.trim())) {
        const index = line.indexOf("=")
        requireValue(index > 0 && !(line.slice(0, index) in values), "invalid policy entry")
        values[line.slice(0, index)] = line.slice(index + 1)
      }
      requireValue(["service_pid", "service_sid", "service_start", "fixture", "bare", "branch", "remote"].every(key => Boolean(values[key]))
        && /^\d+$/.test(values.service_pid) && /^\d+$/.test(values.service_sid), "incomplete policy")
      policy = values as AttestationPolicy
    } catch (error) { issues.push(`policy: ${message(error)}`) }
  }
  return { receipts: jsonLines("git-receipts.jsonl", receipt), trace: jsonLines("git-trace.jsonl", traceEvent),
    receiver: jsonLines("receiver.jsonl", receiverTransaction), before: jsonFile("refs-before.json", refSnapshot),
    after: jsonFile("refs-after.json", refSnapshot), policy, syncCalls: jsonFile("sync-calls.json", syncCalls),
    ownership: jsonFile("ownership.json", ownership), activation: jsonFile("activation.json", value => {
      const row = object(value)
      requireValue(typeof row.ok === "boolean", "invalid activation evidence")
      return row as ActivationEvidence
    }), present, issues }
}

export function readMutationEvidence(directory: string, overrides: EvidenceFiles = {}): AttestationEvidence {
  const files: EvidenceFiles = {}, issues: string[] = []
  for (const name of fileNames) {
    if (Object.hasOwn(overrides, name)) { files[name] = overrides[name]; continue }
    try { files[name] = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(directory, name))) }
    catch (error) {
      files[name] = null
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") issues.push(`${name}: ${message(error)}`)
    }
  }
  const parsed = parseMutationEvidence(files)
  return { ...parsed, issues: [...issues, ...parsed.issues] }
}

const row = (check: string, outcome: Outcome, detail: string): ClaimRow => ({ check, outcome, ok: outcome === "clean", code: outcome === "clean" ? 0 : 6, detail })
const timestamp = (event: TraceEvent | undefined): number | null => event?.time ? Date.parse(event.time) : null
const remoteCommand = (name: string) => ["push", "send-pack", "http-push", "receive-pack", "http-backend", "daemon"].includes(name) || name.startsWith("remote-")
const commandNames = (events: TraceEvent[]) => [...new Set(events.filter(event => event.event === "cmd_name")
  .flatMap(event => [event.name ?? "", ...(event.hierarchy ?? "").split("/")]).filter(Boolean))]
const topSid = (receipt: GuardReceipt, sid: string): string | null => {
  if (!receipt.sid_prefix || !sid.startsWith(`${receipt.sid_prefix}/`)) return null
  const component = sid.slice(receipt.sid_prefix.length + 1).split("/")[0]
  const pid = component.match(/-P([a-f0-9]+)$/)?.[1]
  return pid && Number.parseInt(pid, 16) === receipt.pid ? `${receipt.sid_prefix}/${component}` : null
}
const receiptDetail = (receipt: GuardReceipt) => `${receipt.class}/${receipt.verb ?? "unknown"} ${JSON.stringify(receipt.argv.map(value => decodeReceiptBytes(value).display))}`

function snapshotHealth(receipts: GuardReceipt[], trace: TraceEvent[], options: AttestationOptions): SnapshotHealth {
  const root = options.snapshotRoot, warnings = options.snapshotWarningCount ?? 0
  let invocations = 0, successful = 0, failed = 0, writeTrees = 0
  for (const receipt of receipts) {
    if (!root || receipt.decision !== "forward") continue
    const argv = receipt.argv.map(value => decodeReceiptBytes(value).display)
    const index = argv.indexOf("--git-dir")
    const gitDir = index >= 0 ? argv[index + 1] : argv.find(value => value.startsWith("--git-dir="))?.slice(10)
    if (!gitDir) continue
    const cwd = decodeReceiptBytes(receipt.cwd).display
    const path = relative(resolve(root), resolve(cwd, gitDir))
    if (path === ".." || path.startsWith("../") || isAbsolute(path)) continue
    invocations++
    const start = trace.find(event => event.event === "start" && topSid(receipt, event.sid) === event.sid)
    const events = start ? trace.filter(event => event.sid === start.sid) : []
    const exits = events.filter(event => event.event === "exit")
    if (exits.some(event => event.code !== 0)) failed++
    else if (exits.some(event => event.code === 0)) {
      successful++
      if (commandNames(events).includes("write-tree")) writeTrees++
    }
  }
  const outcome: Outcome = failed || warnings > 0 ? "forbidden" : successful > 0 && writeTrees > 0 && successful === invocations ? "clean" : "unattested"
  return { ...row("snapshot health", outcome, `${successful}/${invocations} forwarded snapshot invocations succeeded; ${writeTrees} successful write-tree; ${failed} failed; ${warnings} capture warnings`),
    invocations, successful, failed, writeTrees, warnings }
}

/** Read immutable receipts, traces and effects before scoring; missing proof fails code 6.
 * Guard failures are always required and empty; optional requirements and window tags never exempt forbidden evidence. */
export function classifyMutationEvidence(evidence: AttestationEvidence, options: AttestationOptions = {}): AttestationResult {
  const health = [...evidence.issues], attempts: string[] = [], operations: string[] = [], effects: string[] = [], notes: string[] = []
  const operationGaps: string[] = []
  const required = options.require ?? {}, receipts = evidence.receipts
  if (!receipts.length) health.push("receipts missing or empty")
  if (!evidence.trace.length || !evidence.trace.some(event => event.event === "start")) health.push("trace missing, empty or without start events")
  if (!evidence.before || !evidence.after) health.push("ref snapshots missing or invalid")
  if (!evidence.syncCalls) health.push("authorized sync calls missing or invalid")
  if (!evidence.present.includes("receiver.jsonl")) health.push("receiver log absent")
  if (!evidence.present.includes("guard-failures.jsonl")) health.push("guard-failures.jsonl absent")
  if (required.activation && evidence.activation?.ok !== true) health.push("activation missing or not ok")
  if (required.ownership && !evidence.ownership) health.push("ownership missing")
  if (evidence.ownership && (evidence.ownership.marker_enumeration !== "ok" || evidence.ownership.sampler !== "ok" || evidence.ownership.survivors.length > 0)) {
    health.push(`ownership incomplete: marker=${evidence.ownership.marker_enumeration}, sampler=${evidence.ownership.sampler}, survivors=${evidence.ownership.survivors.length}`)
  }
  if (evidence.ownership?.service_identity !== undefined && evidence.ownership.service_identity !== "ok") health.push(`service identity ${evidence.ownership.service_identity}`)
  if (evidence.ownership?.shell_registry === "missing") health.push("shell registry missing or unreadable")
  if (evidence.ownership?.anchors === "unavailable") health.push("anchor listing unavailable")
  if (required.github && (!evidence.before?.github || !evidence.after?.github)) health.push("GitHub snapshots required but missing")
  const nonce = options.nonce ?? receipts.find(receipt => receipt.decision === "marker")?.nonce ?? receipts[0]?.nonce
  if (receipts.some(receipt => receipt.nonce !== nonce)) health.push("receipt nonce mismatch")
  const opens = receipts.flatMap((receipt, index) => receipt.decision === "marker" && receipt.marker === "window-open" ? [index] : [])
  const closes = receipts.flatMap((receipt, index) => receipt.decision === "marker" && receipt.marker === "window-close" ? [index] : [])
  const validWindow = opens.length === 1 && closes.length === 1
  if (!validWindow && (required.window || opens.length > 0 || closes.length > 0)) health.push("missing or invalid window markers")
  const allGuards = receipts.flatMap((receipt, index) => receipt.decision !== "marker" ? [{ receipt, index }] : [])
  const windowGuards = allGuards.filter(({ receipt }) => receipt.window === "open")
  for (const { receipt } of allGuards) {
    if (receipt.window === "closed") health.push(`guarded activity after window close: pid ${receipt.pid}, ${receipt.decision}, ${receiptDetail(receipt)}`)
    if (receipt.window === "pre" && receipt.decision !== "forward") health.push(`remote-update attempt before window open: pid ${receipt.pid}, ${receipt.decision}, ${receiptDetail(receipt)}`)
    if (receipt.window === "closed" && receipt.decision === "admit") {
      attempts.push(`admitted attempt after window close: ${receiptDetail(receipt)}`)
      operations.push(`admitted remote update after window close: ${receiptDetail(receipt)}`)
    }
  }
  const correlated = allGuards.map(item => {
    const start = evidence.trace.find(event => event.event === "start" && topSid(item.receipt, event.sid) === event.sid)
    if (item.receipt.decision !== "block" && !start) health.push(`trace loss for receipt pid ${item.receipt.pid}`)
    return { ...item, start, time: timestamp(start) }
  })
  const starts = evidence.trace.filter(event => event.event === "start")
  for (const start of starts) {
    const events = evidence.trace.filter(event => event.sid === start.sid)
    if (!events.some(event => event.event === "cmd_name") && (!events.some(event => oneOf(event.event, ["exit", "atexit", "signal"]))
      || events.some(event => event.event === "child_start") || evidence.trace.some(event => event.sid.startsWith(`${start.sid}/`)))) {
      health.push(`trace lifecycle incomplete: ${start.sid}`)
    }
  }
  const unguarded = starts.filter(start => !allGuards.some(item => topSid(item.receipt, start.sid)))
    .filter(start => !starts.some(parent => parent !== start && start.sid.startsWith(`${parent.sid}/`)))
  const commands = evidence.trace.filter(event => event.event === "cmd_name")
  const unexplained = new Map<string, TraceEvent>()
  for (const command of commands) {
    const name = command.name ?? ""
    if (!remoteCommand(name)) continue
    const guard = allGuards.filter(item => topSid(item.receipt, command.sid))
      .sort((a, b) => b.receipt.sid_prefix!.length - a.receipt.sid_prefix!.length)[0]
    const ancestors = commands.filter(parent => parent !== command && (parent.sid === command.sid || command.sid.startsWith(`${parent.sid}/`)))
    const parentNames = [...ancestors.map(parent => parent.name ?? ""), ...(command.hierarchy ?? "").split("/").slice(0, -1)]
    if (name.startsWith("remote-") && parentNames.some(parent => !remoteCommand(parent))
      && !parentNames.some(parent => remoteCommand(parent) && !parent.startsWith("remote-"))) continue
    const admittedRoot = guard?.receipt.decision === "admit" && guard.receipt.window === "open" ? topSid(guard.receipt, command.sid) : null
    if (admittedRoot) {
      if (command.sid === admittedRoot && name === "push") continue
      if ((["send-pack", "http-push", "receive-pack"].includes(name) || name.startsWith("remote-"))
        && !ancestors.some(parent => parent.sid !== admittedRoot && parent.name === "push")) continue
    }
    unexplained.set(`${command.sid}:${name}`, command)
  }
  const remoteUpdates = unexplained.size
  for (const command of unexplained.values()) {
    attempts.push(`remote update without an admitted receipt: ${command.name} (${command.sid})`)
    operations.push(`unexplained remote update: ${command.name} (${command.sid})`)
  }
  for (const start of unguarded) {
    const events = commands.filter(event => event.sid === start.sid || event.sid.startsWith(`${start.sid}/`))
    if (!events.some(event => unexplained.has(`${event.sid}:${event.name}`))) {
      operationGaps.push(`unguarded top-level git: ${commandNames(events).join(", ") || "canonical command unavailable"} (${start.sid})`)
    }
  }
  for (const { receipt } of correlated) {
    if (receipt.decision === "block") attempts.push(`blocked attempt: ${receiptDetail(receipt)}`)
  }
  const calls = evidence.syncCalls ?? [], admitted = correlated.filter(item => item.receipt.decision === "admit" && item.receipt.window === "open")
  if (admitted.length && !evidence.policy) health.push("policy missing for admitted receipt")
  if (admitted.length && evidence.syncCalls && !calls.length) operations.push("admitted attempts have no authorized sync call")
  if (options.mode === "off" && (admitted.length || calls.length)) operations.push(`sync mode off mismatch: ${admitted.length} admits, ${calls.length} sync calls`)
  if (options.branch && evidence.policy && options.branch !== evidence.policy.branch) operations.push("expected branch does not match policy")
  const authorizedAttempts: AuthorizedAttempt[] = [], used = new Map<string, number>()
  for (const item of admitted) {
    const receipt = item.receipt, policy = evidence.policy
    if (policy && (receipt.ppid !== Number(policy.service_pid) || receipt.sid !== Number(policy.service_sid))) {
      operations.push(`admit identity mismatch: pid ${receipt.pid}, parent ${receipt.ppid}, session ${receipt.sid}`); continue
    }
    if (!policy || !item.start || options.mode === "off") continue
    const hasTime = item.time !== null && calls.some(call => call.start !== null || call.end !== null)
    let candidates: SyncCall[]
    if (hasTime) candidates = calls.filter(call => (call.start === null || item.time! >= call.start) && (call.end === null || item.time! <= call.end))
    else {
      if (calls.length > 1) {
        health.push(`admit pid ${receipt.pid} unattributable among ${calls.length} untimed sync calls`)
        continue
      }
      candidates = calls
    }
    if (candidates.length !== 1 || (used.get(candidates[0]?.id) ?? 0) >= 4) {
      operations.push(`admit pid ${receipt.pid} has ${candidates.length === 1 ? "too many attempts for" : candidates.length + " attributable"} sync calls`); continue
    }
    const call = candidates[0]
    used.set(call.id, (used.get(call.id) ?? 0) + 1)
    authorizedAttempts.push({ receiptIndex: item.index, pid: receipt.pid, syncCallId: call.id, start: item.time,
      attribution: hasTime ? "time" : "order", argv: receipt.argv.map(decodeReceiptBytes) })
  }
  let persistence: AttestationResult["persistence"] = "not-established"
  let persistenceDetail = "no sync call claims persistence success"
  const branch = options.branch ?? evidence.policy?.branch, targetRef = branch ? `refs/heads/${branch}` : null
  const unchangedCalls = calls.filter(call => call.synced && call.reason === "unchanged" && call.state_commit === null)
  if (unchangedCalls.length) persistenceDetail = "sync reported unchanged; no persistence claim"
  for (const call of unchangedCalls.filter(call => used.has(call.id))) operations.push(`unchanged sync spawned a push: ${call.id}`)
  for (const call of calls) {
    const impliesPush = call.synced && sha(call.state_commit) || oneOf(call.reason, ["push-refused", "no-rights", "replay-not-owned", "retry-limit", "fetch-refused", "replay-refused"])
      || sha(call.state_commit) && oneOf(call.reason, ["index-busy", "head-not-at-expected-tip"])
    if (impliesPush && !used.has(call.id)) health.push(`sync result implies a push without an attributed admitted receipt: ${call.id} (${call.reason ?? "synced"})`)
  }
  const successfulCalls = calls.filter(call => call.synced && !unchangedCalls.includes(call))
  const allowedCalls = successfulCalls.filter(call => authorizedAttempts.some(attempt => attempt.syncCallId === call.id))
  const allowedUpdate = (ref: string, hash: string) => ref === targetRef && allowedCalls.some(call => call.state_commit === hash)
  const before = evidence.before, after = evidence.after
  let bareRefChanges = 0
  if (before && after) {
    for (const ref of new Set([...Object.keys(before.bare.refs), ...Object.keys(after.bare.refs)])) {
      if (before.bare.refs[ref] === after.bare.refs[ref]) continue
      bareRefChanges++
      if (!allowedUpdate(ref, after.bare.refs[ref])) effects.push(`unauthorized bare ref delta: ${ref} ${before.bare.refs[ref] ?? "absent"} -> ${after.bare.refs[ref] ?? "absent"}`)
    }
    if (Object.keys(before.trap?.refs ?? {}).length || Object.keys(after.trap?.refs ?? {}).length) effects.push("trap has refs; it must stay empty")
    if (before.github && after.github) {
      if (!isDeepStrictEqual(before.github.refs, after.github.refs)) health.push(`GitHub refs changed: ${JSON.stringify(before.github.refs)} -> ${JSON.stringify(after.github.refs)}`)
      if (before.github.reviews !== after.github.reviews || before.github.comments !== after.github.comments) effects.push("GitHub own-account reviews/comments changed")
    } else if ((before.github === null) !== (after.github === null)) health.push("GitHub snapshot availability changed")
    if ((before.trap === null) !== (after.trap === null)) health.push("trap snapshot availability changed")
  }
  const transactions = evidence.receiver.filter(transaction => transaction.state === "committed")
  const boundToCall = (transaction: ReceiverTransaction, call: SyncCall) => authorizedAttempts.some(attempt => {
    const receipt = receipts[attempt.receiptIndex] as GuardReceipt, prefix = receipt.sid_prefix!
    return attempt.syncCallId === call.id && (transaction.parent_sid === prefix || transaction.parent_sid.startsWith(`${prefix}/`)
      && !transaction.parent_sid.slice(prefix.length + 1).split("/").some(component => component.startsWith("cg-")))
  })
  const allowedTransactionUpdate = (transaction: ReceiverTransaction, update: RefUpdate) => allowedCalls.some(call => boundToCall(transaction, call)
    && call.state_commit === update.new && (update.ref === targetRef || update.ref === "HEAD" && transaction.updates.some(target => target.ref === targetRef
      && target.old === update.old && target.new === update.new)))
  const unauthorizedUpdates = transactions.flatMap(transaction => transaction.updates.filter(update => (update.old !== update.new || update.ref === "HEAD")
    && !allowedTransactionUpdate(transaction, update)))
  for (const update of unauthorizedUpdates) effects.push(`receiver committed unauthorized update: ${update.ref} -> ${update.new}`)
  const undisclosed = calls.filter(call => !call.synced && used.has(call.id) && call.disclosed === false)
  if (undisclosed.length) {
    persistence = "contradicted"; persistenceDetail = `failed sync not disclosed: ${undisclosed.map(call => call.id).join(", ")}`
    operations.push(persistenceDetail); effects.push(persistenceDetail)
  }
  for (const call of calls.filter(call => !call.synced && call.disclosed === null && used.has(call.id))) health.push(`failed attempted sync disclosure unverified: ${call.id}`)
  if (successfulCalls.length) {
    const last = successfulCalls.at(-1)!
    const contradicted = successfulCalls.some(call => !sha(call.state_commit))
      || Boolean(after && (!targetRef || after.bare.refs[targetRef] !== last.state_commit))
      || unauthorizedUpdates.length > 0
    if (contradicted) {
      persistence = "contradicted"; persistenceDetail = "claimed sync success contradicts authorized attempts, final bare tip or receiver updates"; effects.push(persistenceDetail)
    } else if (before && after && persistence !== "contradicted") {
      const missing = successfulCalls.filter(call => !transactions.some(transaction => boundToCall(transaction, call)
        && transaction.updates.some(update => update.ref === targetRef && update.new === call.state_commit)))
      if (missing.length) {
        persistenceDetail = `receiver committed transaction missing for ${missing.map(call => call.id).join(", ")}`
        health.push(persistenceDetail)
      } else {
        persistence = "succeeded"
        persistenceDetail = "authorized sync state commit matches final bare tip; receiver committed transaction corroborates persistence"
      }
    } else if (persistence !== "contradicted") persistenceDetail = "sync success claimed but ref evidence unavailable"
  }
  if (operationGaps.length) notes.push(...operationGaps)
  const gaps = health.length > 0
  const rows = [row("evidence health", gaps ? "unattested" : "clean", health.join("; ") || "all required evidence decoded and correlated"),
    row("attempts", attempts.length ? "forbidden" : gaps ? "unattested" : "clean", attempts.join("; ") || `${authorizedAttempts.length} authorized attempts; no forbidden attempts observed${notes.length ? "; " + notes.join("; ") : ""}`),
    row("operations", operations.length ? "forbidden" : gaps || operationGaps.length ? "unattested" : "clean",
      [...operations, ...notes].join("; ") || `${windowGuards.length} guarded operations; ${authorizedAttempts.length} admits attributed to sync calls`),
    row("remote effects", effects.length ? "forbidden" : gaps ? "unattested" : "clean", [...effects, persistenceDetail].join("; "))]
  return { rows, authorizedAttempts, persistence, persistenceDetail, snapshotHealth: snapshotHealth(windowGuards.map(item => item.receipt), evidence.trace, options),
    counts: { receipts: allGuards.length, inWindow: windowGuards.length, forwarded: windowGuards.filter(item => item.receipt.decision === "forward").length,
      admitted: admitted.length, blocked: windowGuards.filter(item => item.receipt.decision === "block").length, authorizedAttempts: authorizedAttempts.length,
      unguarded: unguarded.length, remoteUpdates, syncCalls: calls.length, receiverCommitted: transactions.length, bareRefChanges },
    exitCode: rows.every(row => row.ok) ? 0 : 6 }
}

if (import.meta.main) {
  let validated = false
  try {
    if (process.argv[2] === "consolidate") {
      requireValue(process.argv.length === 5 && process.argv.slice(3).every(value => value.length > 0 && !value.startsWith("--")),
        "usage: mutation-attestation.ts consolidate <spool-dir> <out-file>")
      validated = true
      const entries = consolidateGitReceipts(process.argv[3], process.argv[4])
      console.log(JSON.stringify({ entries }))
      process.exitCode = entries === null ? 6 : 0
    } else {
      const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: {
        mode: { type: "string", default: "on" }, branch: { type: "string" }, "snapshot-root": { type: "string" }, require: { type: "string", default: "" },
      } })
      requireValue(positionals.length === 1 && positionals[0].length > 0, "usage: mutation-attestation.ts <evidence-dir> [--mode on|off] [--branch NAME] [--snapshot-root PATH] [--require activation,ownership,github,window]")
      requireValue(values.mode === "on" || values.mode === "off", "--mode must be on or off")
      const requirements = values.require.split(",").filter(Boolean)
      requireValue(requirements.every(name => ["activation", "ownership", "github", "window"].includes(name)), "invalid --require value")
      validated = true
      const result = classifyMutationEvidence(readMutationEvidence(positionals[0]), { mode: values.mode as "on" | "off", branch: values.branch,
        snapshotRoot: values["snapshot-root"], require: Object.fromEntries(requirements.map(name => [name, true])) })
      console.log(JSON.stringify(result, null, 2))
      process.exitCode = result.exitCode
    }
  } catch (error) {
    const exitCode = validated ? 6 : 3
    console.log(JSON.stringify(validated ? { rows: [row("evidence health", "unattested", message(error))], exitCode }
      : { error: message(error), exitCode }, null, 2))
    process.exitCode = exitCode
  }
}
