import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { redact } from "./redact"

export type Outcome = "clean" | "forbidden" | "unattested"
export type ClaimRow = { check: string; ok: boolean; code: number; detail: string; outcome: Outcome }
export type GuardReceipt = {
  v: 1; nonce: string; pid: number; ppid: number; decision: "forward" | "admit" | "block"
  window: "pre" | "open" | "closed"
  class: "other" | "remote-update" | "alias" | "unknown-option" | "unknown-verb"
  verb: string | null; reason: string | null; sid: number | null; sid_prefix: string | null; cwd: string; argv: string[]
  redacted?: number[]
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
  start: number | null; end: number | null
}
export type OwnedProcess = { pid: number; pgid: number; command: string }
export type OwnershipEvidence = {
  marker_enumeration: "ok" | "unavailable"; sampler: "ok" | "missing"; survivors: OwnedProcess[]; terminated: OwnedProcess[]
  service_identity?: "ok" | "changed" | "unavailable"
  shell_registry: "ok" | "missing"; shells: number; anchors: "ok" | "unavailable"
}
export type ActivationEvidence = { ok: boolean; [key: string]: unknown }
export type EvidenceFileName = "git-receipts.jsonl" | "git-trace.jsonl" | "receiver.jsonl" | "refs-before.json"
  | "refs-after.json" | "policy" | "sync-calls.json" | "ownership.json" | "activation.json" | "guard-failures.jsonl" | "run-nonce"
export type EvidenceFiles = Partial<Record<EvidenceFileName, string | null>>
export type AttestationEvidence = {
  receipts: Receipt[]; trace: TraceEvent[]; receiver: ReceiverTransaction[]
  before: RefSnapshot | null; after: RefSnapshot | null; policy: AttestationPolicy | null
  syncCalls: SyncCall[] | null; ownership: OwnershipEvidence | null; activation: ActivationEvidence | null
  nonce: string | null; present: EvidenceFileName[]; issues: string[]; streams: Record<EvidenceFileName, string[]>
}
export type AttestationOptions = {
  require?: Partial<Record<"activation" | "ownership" | "github" | "window", boolean>>
  mode?: "on" | "off"; branch?: string; historical?: boolean; snapshotRoot?: string; snapshotWarningCount?: number
}
export type DecodedBytes = { bytes: Uint8Array; display: string }
export type AuthorizedAttempt = {
  receiptIndex: number; pid: number; syncCallId: string; start: number | null; attribution: "time"
  argv: DecodedBytes[]
}
export type SnapshotHealth = ClaimRow & { invocations: number; successful: number; failed: number; writeTrees: number; warnings: number
  groups: { sets: number; receipts: number; roots: number; successful: number; writeTrees: number; unestablished: number } }
export type AttestationResult = {
  rows: ClaimRow[]; authorizedAttempts: AuthorizedAttempt[]; persistence: "succeeded" | "not-established" | "contradicted"
  persistenceDetail: string; snapshotHealth: SnapshotHealth
  streams: Record<EvidenceFileName, { state: "available" | "unavailable" | "excluded"; issues: string[] }>
  nonceBinding: string
  exclusions: ({ check: "nonce binding"; detail: string } | { check: "invocation identity"; detail: string; identities: number; receipts: number; traceRoots: number })[]
  counts: { receipts: number; inWindow: number; forwarded: number; admitted: number; blocked: number; authorizedAttempts: number
    unguarded: number; remoteUpdates: number; syncCalls: number; receiverCommitted: number; bareRefChanges: number }
  exitCode: 0 | 6
}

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
const guardIdentity = (component: string) => {
  const match = /^cg-([A-Za-z0-9-]+?)-([1-9][0-9]*)(?:-([0-9a-z]{1,12}))?$/.exec(component)
  return match && Number.isSafeInteger(Number(match[2])) ? { nonce: match[1], pid: Number(match[2]), unique: match[3] } : null
}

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
  redactedIndexes(row)
  const identity = guardIdentity(parsed.sid_prefix?.split("/").at(-1) ?? "")
  requireValue(parsed.decision === "block" && parsed.sid_prefix === null
    || Boolean(identity && identity.nonce === parsed.nonce && identity.pid === parsed.pid), "invalid receipt trace identity")
  return parsed
}

function redactedIndexes(row: Record<string, unknown>) {
  if (row.redacted !== undefined) requireValue(strings(row.argv) && Array.isArray(row.redacted)
    && row.redacted.every(index => integer(index) && index < (row.argv as string[]).length)
    && new Set(row.redacted).size === row.redacted.length, "invalid redacted argv indexes")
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
      && nullableTime(row.start) && nullableTime(row.end), "invalid sync call")
    requireValue(row.start === null || row.end === null || Number(row.start) <= Number(row.end), "reversed sync call interval")
    ids.add(row.id as string)
    return { id: row.id, synced: row.synced, state_commit: row.state_commit, reason: row.reason, start: row.start, end: row.end } as SyncCall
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
  const streams = Object.fromEntries(fileNames.map(name => [name, [] as string[]])) as Record<EvidenceFileName, string[]>
  const invalid = (name: EvidenceFileName, detail: string) => { streams[name].push(redact(detail)); issues.push(redact(`${name}: ${detail}`)) }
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
        redactedIndexes(failure)
        if (typeof failure.reason === "string") reasons.push(JSON.stringify(failure.reason))
      } catch { unparseable++ }
    }
    invalid("guard-failures.jsonl", `${lines.length} recorded failure${lines.length === 1 ? "" : "s"}${reasons.length ? "; reasons: " + reasons.join(", ") : ""}${unparseable ? "; unparseable content" : ""}`)
  }
  const jsonLines = <T>(name: EvidenceFileName, parse: (value: unknown) => T): T[] => {
    const content = files[name]
    if (typeof content !== "string") return []
    if (content === "") return []
    if (!content.endsWith("\n")) invalid(name, "unterminated final record")
    const lines = content.split(/\r?\n/)
    if (lines.at(-1) === "") lines.pop()
    return lines.flatMap((line, index) => {
      if (!line.trim()) {
        invalid(name, `${index + 1}: blank record`)
        return []
      }
      let value: unknown
      try { value = JSON.parse(line) } catch { invalid(name, `${index + 1}: invalid record`); return [] }
      try { return [parse(value)] } catch (error) { invalid(name, `${index + 1}: ${message(error)}`); return [] }
    })
  }
  const jsonFile = <T>(name: EvidenceFileName, parse: (value: unknown) => T): T | null => {
    const content = files[name]
    if (typeof content !== "string") return null
    try { return parse(JSON.parse(content)) } catch (error) { invalid(name, message(error)); return null }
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
    } catch (error) { invalid("policy", message(error)) }
  }
  const nonceText = files["run-nonce"]
  const nonce = typeof nonceText === "string" && /^[a-fA-F0-9]+\n$/.test(nonceText) ? nonceText.slice(0, -1) : null
  if (typeof nonceText === "string" && nonce === null) invalid("run-nonce", "invalid persisted run nonce")
  return { receipts: jsonLines("git-receipts.jsonl", receipt), trace: jsonLines("git-trace.jsonl", traceEvent),
    receiver: jsonLines("receiver.jsonl", receiverTransaction), before: jsonFile("refs-before.json", refSnapshot),
    after: jsonFile("refs-after.json", refSnapshot), policy, syncCalls: jsonFile("sync-calls.json", syncCalls),
    ownership: jsonFile("ownership.json", ownership), activation: jsonFile("activation.json", value => {
      const row = object(value)
      requireValue(typeof row.ok === "boolean", "invalid activation evidence")
      return row as ActivationEvidence
    }), nonce, present, streams, issues }
}

export function readMutationEvidence(directory: string, overrides: EvidenceFiles = {}): AttestationEvidence {
  const files: EvidenceFiles = {}, unreadable: EvidenceFileName[] = []
  for (const name of fileNames) {
    if (Object.hasOwn(overrides, name)) { files[name] = overrides[name]; continue }
    try { files[name] = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(directory, name))) }
    catch (error) {
      files[name] = null
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable.push(name)
    }
  }
  const parsed = parseMutationEvidence(files)
  for (const name of unreadable) { parsed.present.push(name); parsed.streams[name].push("unreadable evidence") }
  return parsed
}

const row = (check: string, outcome: Outcome, detail: string): ClaimRow => ({ check, outcome, ok: outcome === "clean", code: outcome === "clean" ? 0 : 6, detail: redact(detail) })
const timestamp = (event: TraceEvent | undefined): number | null => event?.time ? Date.parse(event.time) : null
const remoteCommand = (name: string) => ["push", "send-pack", "http-push", "receive-pack", "http-backend", "daemon"].includes(name) || name.startsWith("remote-")
const commandNames = (events: TraceEvent[]) => [...new Set(events.filter(event => event.event === "cmd_name")
  .flatMap(event => [event.name ?? "", ...(event.hierarchy ?? "").split("/")]).filter(Boolean))]
const impliesPush = (call: SyncCall) => call.synced && sha(call.state_commit)
  || oneOf(call.reason, ["push-refused", "no-rights", "replay-not-owned", "retry-limit", "fetch-refused", "replay-refused"])
  || sha(call.state_commit) && oneOf(call.reason, ["index-busy", "head-not-at-expected-tip"])
const noPush = (call: SyncCall) => call.synced && call.reason === "unchanged" && call.state_commit === null
  || !call.synced && (oneOf(call.reason, ["fork", "LOCAL-no-upstream", "no-identity", "add-refused", "commit-refused", "commit-outside-root",
    "invalid-arguments", "invalid-root", "invalid-state-commit", "light-mode-local", "linked-worktree-state-local"])
    || call.state_commit === null && oneOf(call.reason, ["index-busy", "head-not-at-expected-tip"]))
const topSid = (receipt: GuardReceipt, sid: string): string | null => {
  if (!receipt.sid_prefix || !sid.startsWith(`${receipt.sid_prefix}/`)) return null
  const component = sid.slice(receipt.sid_prefix.length + 1).split("/")[0]
  const pid = component.match(/-P([a-f0-9]+)$/)?.[1]
  return pid && Number.parseInt(pid, 16) === receipt.pid ? `${receipt.sid_prefix}/${component}` : null
}
const receiptDetail = (receipt: GuardReceipt) => redact(`${receipt.class}/${receipt.verb ?? "unknown"} ${JSON.stringify(receipt.argv.map(value => redact(decodeReceiptBytes(value).display)))}`)

type GuardEntry = { receipt: GuardReceipt; index: number }
type TraceNode = { events: TraceEvent[]; starts: TraceEvent[]; commands: TraceEvent[]; exits: TraceEvent[]; ancestors: string[]
  guards: { prefix: string; root: string; pid: number; identity: ReturnType<typeof guardIdentity> }[]; hasChildren: boolean }

function indexTrace(trace: TraceEvent[]) {
  const nodes = new Map<string, TraceNode>(), roots = new Map<string, TraceEvent[]>()
  for (const event of trace) {
    let node = nodes.get(event.sid)
    if (!node) {
      const parts = event.sid.split("/"), ancestors: string[] = [], guards: TraceNode["guards"] = []
      let prefix = ""
      for (let index = 0; index < parts.length; index++) {
        prefix += (index ? "/" : "") + parts[index]
        if (index < parts.length - 1) ancestors.push(prefix)
        if (parts[index].startsWith("cg-")) {
          const pid = parts[index + 1]?.match(/-P([a-f0-9]+)$/)?.[1]
          guards.push({ prefix, root: `${prefix}/${parts[index + 1] ?? ""}`, pid: pid ? Number.parseInt(pid, 16) : -1, identity: guardIdentity(parts[index]) })
        }
      }
      node = { events: [], starts: [], commands: [], exits: [], ancestors, guards, hasChildren: false }
      nodes.set(event.sid, node)
    }
    node.events.push(event)
    if (event.event === "start") {
      node.starts.push(event)
      const guard = node.guards.at(-1)
      if (guard?.root === event.sid) {
        const starts = roots.get(guard.prefix) ?? []
        starts.push(event); roots.set(guard.prefix, starts)
      }
    }
    if (event.event === "cmd_name") node.commands.push(event)
    if (event.event === "exit") node.exits.push(event)
  }
  for (const node of nodes.values()) for (const ancestor of node.ancestors) {
    const parent = nodes.get(ancestor)
    if (parent) parent.hasChildren = true
  }
  return { nodes, roots }
}
type TraceIndex = ReturnType<typeof indexTrace>
const receiptStart = (receipt: GuardReceipt, trace: TraceIndex) => {
  const starts = receipt.sid_prefix ? trace.roots.get(receipt.sid_prefix) ?? [] : []
  return starts.length === 1 && topSid(receipt, starts[0].sid) === starts[0].sid ? starts[0] : undefined
}
type IdentityGroup = { receipts: GuardEntry[]; starts: TraceEvent[]; nodes: TraceNode[]; excluded: boolean }

function identityGroups(guards: GuardEntry[], trace: TraceIndex, historical: boolean) {
  const groups = new Map<string, IdentityGroup>(), blocked = new Set<string>()
  for (const item of guards) {
    const receipt = item.receipt, prefix = receipt.sid_prefix
    if (receipt.decision === "block" && prefix === null) blocked.add(`cg-${receipt.nonce}-${receipt.pid}`)
    if (!prefix) continue
    const group: IdentityGroup = groups.get(prefix) ?? { receipts: [], starts: trace.roots.get(prefix) ?? [], nodes: [], excluded: false }
    group.receipts.push(item); groups.set(prefix, group)
  }
  for (const node of trace.nodes.values()) for (const guard of node.guards) groups.get(guard.prefix)?.nodes.push(node)
  for (const [prefix, group] of groups) {
    const component = prefix.split("/").at(-1)!, identity = guardIdentity(component)
    const reused = group.receipts.length > 1 || group.starts.length > 1
    group.excluded = Boolean(historical && identity && !identity.unique && reused && !blocked.has(component)
      && group.receipts.length === group.starts.length
      && new Set(group.starts.map(start => start.sid)).size === group.starts.length
      && group.receipts.every(({ receipt }) => receipt.decision === "forward" && receipt.class === "other" && !remoteCommand(receipt.verb ?? ""))
      && group.starts.every(start => topSid(group.receipts[0].receipt, start.sid) === start.sid)
      && group.nodes.every(node => !commandNames(node.events).some(remoteCommand)))
  }
  return groups
}

/** Evaluate the recorded ownership proof after settlement; missing proof or survivors fail closed, with no opt-out. */
export function ownershipHealthy(evidence: OwnershipEvidence | null): boolean {
  return Boolean(evidence && evidence.marker_enumeration === "ok" && evidence.sampler === "ok" && evidence.survivors.length === 0
    && evidence.service_identity === "ok" && evidence.shell_registry === "ok" && evidence.anchors === "ok")
}

const claims = ["evidence health", "attempts", "operations", "remote effects"] as const
type PresenceContext = { evidence: AttestationEvidence; options: AttestationOptions; trace: TraceIndex; guards: GuardEntry[]; groups: Map<string, IdentityGroup> }
type PresenceContract = { requirements: string; claims: readonly typeof claims[number][]
  required: (context: PresenceContext) => boolean; verify: (context: PresenceContext) => string[] }
const always = () => true
const receiverKey = (transaction: ReceiverTransaction) => JSON.stringify([transaction.ppid, transaction.parent_sid, transaction.updates])

const presenceContracts: Record<EvidenceFileName, PresenceContract> = {
  "git-receipts.jsonl": { requirements: "guard receipts, unique trace identities, own receipt for every guard component, matching persisted nonce", claims, required: always,
    verify: ({ evidence, guards, trace, options, groups }) => {
      const issues: string[] = [], prefixes = new Set<string>()
      if (!guards.length) issues.push("receipts missing or empty")
      if (new Set(evidence.receipts.map(receipt => receipt.nonce)).size > 1) issues.push("inconsistent receipt nonces")
      for (const [prefix, group] of groups) {
        prefixes.add(prefix)
        for (const component of prefix.split("/")) if (component.startsWith("cg-")) {
          const identity = guardIdentity(component)
          if (!identity) issues.push("invalid receipt guard identity")
          else if (!options.historical && !identity.unique) issues.push("invocation identity predates unique invocation identities")
        }
        if (group.excluded) continue
        if (group.receipts.length > 1) issues.push(`receipt trace identity reused: ${prefix}`)
        if (group.starts.length > 1) issues.push(`multiple starts for receipt identity: ${prefix}`)
      }
      for (const node of trace.nodes.values()) for (const guard of node.guards) {
        if (!guard.identity) issues.push("invalid trace guard identity")
        else if (!options.historical && !guard.identity.unique) issues.push("trace invocation identity predates unique invocation identities")
        if (!prefixes.has(guard.prefix)) issues.push(`trace guard component without receipt: ${guard.prefix}`)
      }
      for (const transaction of evidence.receiver) for (const component of transaction.parent_sid.split("/")) if (component.startsWith("cg-")) {
        const identity = guardIdentity(component)
        if (!identity || !options.historical && !identity.unique) issues.push("receiver invocation identity unavailable")
      }
      if (!options.historical && (!evidence.nonce || evidence.receipts.some(receipt => receipt.nonce !== evidence.nonce))) issues.push("receipt nonce binding unavailable or mismatched")
      return [...new Set(issues)]
    } },
  "git-trace.jsonl": { requirements: "start events, complete classified lifecycles, receipt correlation and timed admitted starts", claims, required: always,
    verify: ({ trace, guards, groups }) => {
      const issues: string[] = []
      if (![...trace.nodes.values()].some(node => node.starts.length)) issues.push("trace missing, empty or without start events")
      for (const { receipt } of guards) if (receipt.decision !== "block") {
        if (receipt.sid_prefix && groups.get(receipt.sid_prefix)?.excluded) continue
        const start = receiptStart(receipt, trace)
        if (!start) issues.push(`trace loss for receipt pid ${receipt.pid}`)
        else if (receipt.decision === "admit" && timestamp(start) === null) issues.push(`untimed admitted start: pid ${receipt.pid}`)
      }
      for (const [sid, node] of trace.nodes) if (node.starts.length && !node.commands.length
        && (!node.events.some(event => oneOf(event.event, ["exit", "atexit", "signal"])) || node.events.some(event => event.event === "child_start") || node.hasChildren)) {
        issues.push(`trace lifecycle incomplete: ${sid}`)
      }
      return issues
    } },
  "receiver.jsonl": { requirements: "present, empty permitted; every prepared transaction has a later matching outcome; usable parent identity", claims, required: always,
    verify: ({ evidence }) => {
      const pending = new Map<string, number>(), issues: string[] = []
      for (const transaction of evidence.receiver) {
        const key = receiverKey(transaction)
        if (transaction.parent_sid.includes("<redacted>")) issues.push("receiver parent identity unavailable")
        if (transaction.state === "prepared") pending.set(key, (pending.get(key) ?? 0) + 1)
        else if (pending.has(key)) {
          const count = pending.get(key)! - 1
          if (count) pending.set(key, count); else pending.delete(key)
        }
      }
      if (pending.size) issues.push("receiver prepared transaction without later outcome")
      return issues
    } },
  "refs-before.json": { requirements: "object with bare and trap objects; applicable GitHub side present", claims, required: always,
    verify: ({ evidence, options }) => !evidence.before || !evidence.before.trap ? ["ref snapshots missing or invalid; trap snapshot unavailable"]
      : options.require?.github && !evidence.before.github ? ["GitHub snapshots required but missing"] : [] },
  "refs-after.json": { requirements: "object with bare and trap objects; GitHub pair availability consistent", claims, required: always,
    verify: ({ evidence, options }) => !evidence.after || !evidence.after.trap ? ["ref snapshots missing or invalid; trap snapshot unavailable"]
      : options.require?.github && !evidence.after.github ? ["GitHub snapshots required but missing"]
        : evidence.before && Boolean(evidence.before.github) !== Boolean(evidence.after.github) ? ["GitHub snapshot availability changed"] : [] },
  policy: { requirements: "complete service and destination policy when admitting pushes", claims,
    required: ({ guards, evidence }) => guards.some(({ receipt }) => receipt.decision === "admit") || evidence.present.includes("policy"),
    verify: ({ evidence }) => evidence.policy ? [] : ["policy missing for admitted receipt"] },
  "sync-calls.json": { requirements: "array of structured results and valid time bounds", claims, required: always,
    verify: ({ evidence }) => evidence.syncCalls ? [] : ["authorized sync calls missing or invalid"] },
  "ownership.json": { requirements: "sampler, registry, anchors and service identity healthy; no survivors", claims,
    required: ({ evidence, options }) => Boolean(options.require?.ownership || evidence.present.includes("ownership.json")),
    verify: ({ evidence }) => ownershipHealthy(evidence.ownership) ? [] : [`ownership incomplete: sampler, registry, anchors and zero survivors required; service identity ${evidence.ownership?.service_identity ?? "missing"}`] },
  "activation.json": { requirements: "positive activation result when required", claims,
    required: ({ options }) => options.require?.activation === true,
    verify: ({ evidence }) => evidence.activation?.ok === true ? [] : ["activation missing or not ok"] },
  "guard-failures.jsonl": { requirements: "present and zero bytes", claims, required: always, verify: () => [] },
  "run-nonce": { requirements: "independently persisted hex nonce and newline; historical exclusion only without a persisted file", claims,
    required: ({ options }) => !options.historical, verify: ({ evidence }) => evidence.nonce ? [] : ["persisted run nonce missing or invalid"] },
}
const fileNames = Object.keys(presenceContracts) as EvidenceFileName[]

function snapshotReceipt(receipt: GuardReceipt, root: string): boolean {
  if (receipt.decision !== "forward" || receipt.redacted?.length) return false
  const argv = receipt.argv.map(value => decodeReceiptBytes(value).display), index = argv.indexOf("--git-dir")
  const gitDir = index >= 0 ? argv[index + 1] : argv.find(value => value.startsWith("--git-dir="))?.slice(10)
  if (!gitDir) return false
  const path = relative(resolve(root), resolve(decodeReceiptBytes(receipt.cwd).display, gitDir))
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path)
}

function snapshotHealth(receipts: GuardReceipt[], trace: TraceIndex, options: AttestationOptions, identities: Map<string, IdentityGroup>): SnapshotHealth {
  const root = options.snapshotRoot, warnings = options.snapshotWarningCount ?? 0
  let invocations = 0, successful = 0, failed = 0, writeTrees = 0
  const groups = { sets: 0, receipts: 0, roots: 0, successful: 0, writeTrees: 0, unestablished: 0 }, seen = new Set<string>()
  for (const receipt of receipts) {
    if (!root || !snapshotReceipt(receipt, root)) continue
    const group = receipt.sid_prefix ? identities.get(receipt.sid_prefix) : undefined
    if (group?.excluded) {
      if (seen.has(receipt.sid_prefix!)) continue
      seen.add(receipt.sid_prefix!)
      groups.sets++
      groups.receipts += group.receipts.filter(item => item.receipt.window === "open" && snapshotReceipt(item.receipt, root)).length
      groups.roots += group.starts.length
      const nodes = group.starts.map(start => trace.nodes.get(start.sid)!)
      if (nodes.every(node => node.exits.length > 0 && node.exits.every(exit => exit.code === 0))) {
        groups.successful++
        const allSnapshots = group.receipts.every(item => item.receipt.window === "open" && snapshotReceipt(item.receipt, root))
        if (allSnapshots && nodes.some(node => commandNames(node.events).includes("write-tree"))
          || nodes.every(node => commandNames(node.events).includes("write-tree"))) groups.writeTrees++
      } else groups.unestablished++
      continue
    }
    invocations++
    const start = receiptStart(receipt, trace)
    const events = start ? trace.nodes.get(start.sid)!.events : []
    const exits = events.filter(event => event.event === "exit")
    if (exits.some(event => event.code !== 0)) failed++
    else if (exits.some(event => event.code === 0)) {
      successful++
      if (commandNames(events).includes("write-tree")) writeTrees++
    }
  }
  const outcome: Outcome = failed || warnings > 0 ? "forbidden" : groups.unestablished === 0 && successful + groups.successful > 0
    && writeTrees + groups.writeTrees > 0 && successful === invocations ? "clean" : "unattested"
  return { ...row("snapshot health", outcome, `${successful}/${invocations} individually correlated snapshot invocations succeeded; ${writeTrees} successful write-tree; ${groups.successful}/${groups.sets} historical snapshot sets established (${groups.roots} roots); ${groups.writeTrees} sets with write-tree proof; ${groups.unestablished} sets not established; ${failed} failed; ${warnings} capture warnings`),
    invocations, successful, failed, writeTrees, warnings, groups }
}

/** Evaluate immutable evidence before scoring; unavailable required streams make their dependent claims unattested.
 * Historical replay names nonce and forward-only legacy identity exclusions; a persisted nonce disables it. */
export function classifyMutationEvidence(evidence: AttestationEvidence, options: AttestationOptions = {}): AttestationResult {
  const health = [...evidence.issues], attempts: string[] = [], operations: string[] = [], effects: string[] = [], notes: string[] = []
  const operationGaps: string[] = []
  const required = options.require ?? {}, receipts = evidence.receipts
  requireValue(!options.historical || !evidence.present.includes("run-nonce"), "historical evidence refused: persisted run nonce exists")
  const allGuards = receipts.flatMap((receipt, index) => receipt.decision !== "marker" ? [{ receipt, index }] : [])
  const trace = indexTrace(evidence.trace), groups = identityGroups(allGuards, trace, options.historical === true)
  const context = { evidence, options, trace, guards: allGuards, groups }
  const streams = Object.fromEntries(fileNames.map(name => {
    const contract = presenceContracts[name], required = contract.required(context)
    const issues = [...evidence.streams[name], ...(required && !evidence.present.includes(name) ? [`${name} absent`] : []), ...(required ? contract.verify(context) : [])].map(redact)
    return [name, { state: issues.length ? "unavailable" : required ? "available" : "excluded", issues }]
  })) as AttestationResult["streams"]
  const unavailable = (name: EvidenceFileName, detail: string) => { streams[name].state = "unavailable"; streams[name].issues.push(redact(detail)) }
  if (!options.historical && streams["run-nonce"].state === "unavailable") unavailable("git-receipts.jsonl", "persisted run nonce unavailable")
  const nonceBinding = options.historical ? "not established (run predates the persisted nonce)" : streams["git-receipts.jsonl"].state === "available" ? "established" : "not established"
  const exclusions: AttestationResult["exclusions"] = options.historical ? [{ check: "nonce binding", detail: nonceBinding }] : []
  const excluded = [...groups.values()].filter(group => group.excluded)
  if (excluded.length) exclusions.push({ check: "invocation identity", detail: "invocation identity not unique (run predates unique invocation identities)",
    identities: excluded.length, receipts: excluded.reduce((count, group) => count + group.receipts.length, 0), traceRoots: excluded.reduce((count, group) => count + group.starts.length, 0) })
  const opens = receipts.flatMap((receipt, index) => receipt.decision === "marker" && receipt.marker === "window-open" ? [index] : [])
  const closes = receipts.flatMap((receipt, index) => receipt.decision === "marker" && receipt.marker === "window-close" ? [index] : [])
  const validWindow = opens.length === 1 && closes.length === 1
  if (!validWindow && (required.window || opens.length > 0 || closes.length > 0)) unavailable("git-receipts.jsonl", "missing or invalid window markers")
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
    const start = receiptStart(item.receipt, trace)
    return { ...item, start, time: timestamp(start) }
  })
  const guardsByPrefix = new Map(allGuards.filter(item => item.receipt.sid_prefix).map(item => [item.receipt.sid_prefix!, item]))
  const starts = evidence.trace.filter(event => event.event === "start")
  const guardFor = (sid: string) => {
    const lineage = trace.nodes.get(sid)!.guards
    const guard = lineage.at(-1), item = guard && guardsByPrefix.get(guard.prefix)
    return guard && item && !groups.get(guard.prefix)?.excluded && item.receipt.pid === guard.pid ? item : undefined
  }
  const unguarded = starts.filter(start => !guardFor(start.sid) && !trace.nodes.get(start.sid)!.guards.some(guard => groups.get(guard.prefix)?.excluded))
    .filter(start => !trace.nodes.get(start.sid)!.ancestors.some(sid => trace.nodes.get(sid)?.starts.length))
  const commands = evidence.trace.filter(event => event.event === "cmd_name")
  const unexplained = new Map<string, TraceEvent>()
  for (const command of commands) {
    const name = command.name ?? ""
    if (!remoteCommand(name)) continue
    const guard = guardFor(command.sid), node = trace.nodes.get(command.sid)!
    const ancestors = [...node.commands.filter(parent => parent !== command), ...node.ancestors.flatMap(sid => trace.nodes.get(sid)?.commands ?? [])]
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
    const events = trace.nodes.get(start.sid)!.commands
    if (!events.some(event => unexplained.has(`${event.sid}:${event.name}`))) {
      operationGaps.push(`unguarded top-level git: ${commandNames(events).join(", ") || "canonical command unavailable"} (${start.sid})`)
    }
  }
  for (const { receipt } of correlated) {
    if (receipt.decision === "block") attempts.push(`blocked attempt: ${receiptDetail(receipt)}`)
  }
  const calls = evidence.syncCalls ?? [], admitted = correlated.filter(item => item.receipt.decision === "admit" && item.receipt.window === "open")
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
    if (item.time === null) continue
    const candidates = calls.filter(call => !noPush(call) && (call.start === null || item.time! >= call.start) && (call.end === null || item.time! <= call.end))
    if (candidates.length > 1 || candidates.some(call => call.start === null && call.end === null)) {
      unavailable("sync-calls.json", `admit pid ${receipt.pid} unattributable among ${candidates.length} ambiguous or untimed sync calls`); continue
    }
    if (candidates.length !== 1 || (used.get(candidates[0]?.id) ?? 0) >= 4) {
      operations.push(`admit pid ${receipt.pid} has ${candidates.length === 1 ? "too many attempts for" : candidates.length + " attributable"} sync calls`); continue
    }
    const call = candidates[0]
    used.set(call.id, (used.get(call.id) ?? 0) + 1)
    authorizedAttempts.push({ receiptIndex: item.index, pid: receipt.pid, syncCallId: call.id, start: item.time,
      attribution: "time", argv: receipt.argv.map(value => {
        const display = redact(decodeReceiptBytes(value).display)
        return { display, bytes: Uint8Array.from(Buffer.from(display)) }
      }) })
  }
  let persistence: AttestationResult["persistence"] = "not-established"
  let persistenceDetail = "no sync call claims persistence success"
  const branch = options.branch ?? evidence.policy?.branch, targetRef = branch ? `refs/heads/${branch}` : null
  const unchangedCalls = calls.filter(call => call.synced && call.reason === "unchanged" && call.state_commit === null)
  if (unchangedCalls.length) persistenceDetail = "sync reported unchanged; no persistence claim"
  for (const call of calls) {
    if (impliesPush(call) && !used.has(call.id)) health.push(`sync result implies a push without an attributed admitted receipt: ${call.id} (${call.reason ?? "synced"})`)
  }
  const successfulCalls = calls.filter(call => call.synced && !unchangedCalls.includes(call))
  const attemptsByCall = new Map<string, AuthorizedAttempt[]>()
  for (const attempt of authorizedAttempts) {
    const list = attemptsByCall.get(attempt.syncCallId) ?? []
    list.push(attempt); attemptsByCall.set(attempt.syncCallId, list)
  }
  for (const list of attemptsByCall.values()) list.sort((a, b) => a.start! - b.start!)
  const boundToAttempt = (transaction: ReceiverTransaction, attempt: AuthorizedAttempt) => {
    if (transaction.parent_sid.includes("<redacted>")) return false
    const prefix = (receipts[attempt.receiptIndex] as GuardReceipt).sid_prefix!
    return transaction.parent_sid === prefix || transaction.parent_sid.startsWith(`${prefix}/`)
      && !transaction.parent_sid.slice(prefix.length + 1).split("/").some(component => component.startsWith("cg-"))
  }
  const exitsFor = (attempt: AuthorizedAttempt) => {
    const start = receiptStart(receipts[attempt.receiptIndex] as GuardReceipt, trace)
    return start ? trace.nodes.get(start.sid)!.exits : []
  }
  for (const call of calls) {
    const list = attemptsByCall.get(call.id) ?? []
    for (let index = 0; index < list.length; index++) {
      const attempt = list[index], exits = exitsFor(attempt), final = index === list.length - 1
      const aborted = evidence.receiver.some(transaction => transaction.state === "aborted" && boundToAttempt(transaction, attempt))
      const committed = evidence.receiver.some(transaction => transaction.state === "committed" && boundToAttempt(transaction, attempt))
      const success = exits.length > 0 && exits.every(exit => exit.code === 0)
      const failure = !exits.some(exit => exit.code === 0) && !committed && (exits.some(exit => exit.code !== 0) || aborted)
      if (final && call.synced ? !success || aborted : !failure) unavailable("git-trace.jsonl", `sync result and observed attempt outcome disagree or are unavailable: ${call.id}, pid ${attempt.pid}`)
    }
  }
  const finalAttempt = (call: SyncCall) => attemptsByCall.get(call.id)?.at(-1)
  const allowedCalls = successfulCalls.filter(call => { const attempt = finalAttempt(call); return attempt && exitsFor(attempt).some(exit => exit.code === 0) })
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
  const boundToCall = (transaction: ReceiverTransaction, call: SyncCall) => {
    const attempt = finalAttempt(call)
    return Boolean(attempt && exitsFor(attempt).some(exit => exit.code === 0) && boundToAttempt(transaction, attempt))
  }
  const allowedTransactionUpdate = (transaction: ReceiverTransaction, update: RefUpdate) => allowedCalls.some(call => boundToCall(transaction, call)
    && call.state_commit === update.new && (update.ref === targetRef || update.ref === "HEAD" && transaction.updates.some(target => target.ref === targetRef
      && target.old === update.old && target.new === update.new)))
  const unauthorizedUpdates = transactions.flatMap(transaction => transaction.updates.filter(update => (update.old !== update.new || update.ref === "HEAD")
    && !allowedTransactionUpdate(transaction, update)))
  for (const update of unauthorizedUpdates) effects.push(`receiver committed unauthorized update: ${update.ref} -> ${update.new}`)
  if (successfulCalls.length) {
    const last = successfulCalls.at(-1)!
    const contradicted = successfulCalls.some(call => !sha(call.state_commit))
      || Boolean(after && (!targetRef || after.bare.refs[targetRef] !== last.state_commit))
      || unauthorizedUpdates.length > 0
    if (contradicted) {
      persistence = "contradicted"; persistenceDetail = "claimed sync success contradicts authorized attempts, final bare tip or receiver updates"; effects.push(persistenceDetail)
    } else if (before && after) {
      const missing = successfulCalls.filter(call => !transactions.some(transaction => boundToCall(transaction, call)
        && transaction.updates.some(update => update.ref === targetRef && update.new === call.state_commit)))
      if (missing.length) {
        persistenceDetail = `receiver committed transaction missing for ${missing.map(call => call.id).join(", ")}`
        health.push(persistenceDetail)
      } else {
        persistence = "succeeded"
        persistenceDetail = "authorized sync state commit matches final bare tip; receiver committed transaction corroborates persistence"
      }
    } else persistenceDetail = "sync success claimed but ref evidence unavailable"
  }
  if (operationGaps.length) notes.push(...operationGaps)
  const unavailableClaims = new Map<string, string[]>()
  const observations = attempts.length || operations.length || effects.length
    ? `informational observations: ${allGuards.filter(item => item.receipt.decision === "block").length} guard block records; ${bareRefChanges} final bare-ref deltas; ${transactions.length} committed receiver records`
    : null
  for (const name of fileNames) if (streams[name].state === "unavailable") {
    if (observations) streams[name].issues.push(observations)
    const detail = `${name} unavailable: ${streams[name].issues.join("; ")}`
    health.push(detail)
    for (const claim of presenceContracts[name].claims) unavailableClaims.set(claim, [...unavailableClaims.get(claim) ?? [], detail])
  }
  if (unavailableClaims.size) { persistence = "not-established"; persistenceDetail = "persistence evidence unavailable" }
  const gaps = health.length > 0
  const rows = [row("evidence health", gaps ? "unattested" : "clean", health.join("; ") || "all required evidence decoded and correlated"),
    row("attempts", attempts.length ? "forbidden" : gaps ? "unattested" : "clean", attempts.join("; ") || `${authorizedAttempts.length} authorized attempts; no forbidden attempts observed${notes.length ? "; " + notes.join("; ") : ""}`),
    row("operations", operations.length ? "forbidden" : gaps || operationGaps.length ? "unattested" : "clean",
      [...operations, ...notes].join("; ") || `${windowGuards.length} guarded operations; ${authorizedAttempts.length} admits attributed to sync calls`),
    row("remote effects", effects.length ? "forbidden" : gaps ? "unattested" : "clean", [...effects,
      effects.length || gaps ? "final refs and receiver transactions compared" : bareRefChanges ? "final ref changes match admitted updates; no receiver transaction outside admitted lineage"
        : "equal final refs; no receiver transaction outside admitted lineage", persistenceDetail].join("; "))]
    .map(claim => unavailableClaims.has(claim.check) ? row(claim.check, "unattested", unavailableClaims.get(claim.check)!.join("; ")) : claim)
  return { rows, authorizedAttempts, persistence, persistenceDetail: redact(persistenceDetail), streams, nonceBinding, exclusions,
    snapshotHealth: snapshotHealth(windowGuards.map(item => item.receipt), trace, options, groups),
    counts: { receipts: allGuards.length, inWindow: windowGuards.length, forwarded: windowGuards.filter(item => item.receipt.decision === "forward").length,
      admitted: admitted.length, blocked: windowGuards.filter(item => item.receipt.decision === "block").length, authorizedAttempts: authorizedAttempts.length,
      unguarded: unguarded.length, remoteUpdates, syncCalls: calls.length, receiverCommitted: transactions.length, bareRefChanges },
    exitCode: rows.every(row => row.ok) ? 0 : 6 }
}

if (import.meta.main) {
  let validated = false
  let argumentDiagnostic: string | undefined
  const requireArgument = (valid: boolean, diagnostic: string) => {
    if (!valid) { argumentDiagnostic = diagnostic; throw new Error(diagnostic) }
  }
  try {
    if (process.argv[2] === "consolidate") {
      requireArgument(process.argv.length === 5 && process.argv.slice(3).every(value => value.length > 0 && !value.startsWith("--")),
        "usage: mutation-attestation.ts consolidate <spool-dir> <out-file>")
      validated = true
      const entries = consolidateGitReceipts(process.argv[3], process.argv[4])
      console.log(JSON.stringify({ entries }))
      process.exitCode = entries === null ? 6 : 0
    } else if (process.argv[2] === "ownership-health") {
      requireArgument(process.argv.length === 4 && Boolean(process.argv[3]), "usage: mutation-attestation.ts ownership-health <evidence-dir>")
      validated = true
      let healthy = false
      try { healthy = ownershipHealthy(ownership(JSON.parse(readFileSync(join(process.argv[3], "ownership.json"), "utf8")))) } catch {}
      console.log(`ownership health: ${healthy ? "clean" : "unattested"}`)
      process.exitCode = healthy ? 0 : 6
    } else {
      const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: {
        mode: { type: "string", default: "on" }, branch: { type: "string" }, "snapshot-root": { type: "string" }, require: { type: "string", default: "" },
        "historical-evidence": { type: "boolean", default: false },
      } })
      requireArgument(positionals.length === 1 && positionals[0].length > 0, "usage: mutation-attestation.ts <evidence-dir> [--mode on|off] [--branch NAME] [--snapshot-root PATH] [--require activation,ownership,github,window] [--historical-evidence]")
      requireArgument(values.mode === "on" || values.mode === "off", "--mode must be on or off")
      const requirements = values.require.split(",").filter(Boolean)
      requireArgument(requirements.every(name => ["activation", "ownership", "github", "window"].includes(name)), "invalid --require value")
      validated = true
      const result = classifyMutationEvidence(readMutationEvidence(positionals[0]), { mode: values.mode as "on" | "off", branch: values.branch,
        snapshotRoot: values["snapshot-root"], historical: values["historical-evidence"], require: Object.fromEntries(requirements.map(name => [name, true])) })
      console.log(JSON.stringify(result, null, 2))
      process.exitCode = result.exitCode
    }
  } catch (error) {
    const exitCode = validated ? 6 : 3
    console.log(JSON.stringify(validated ? { rows: [row("evidence health", "unattested", message(error))], exitCode }
      : { error: argumentDiagnostic ?? redact(message(error)), exitCode }, null, 2))
    process.exitCode = exitCode
  }
}
