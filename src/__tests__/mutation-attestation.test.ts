import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { classifyMutationEvidence, consolidateGitReceipts, decodeReceiptBytes, ownershipHealthy, parseMutationEvidence, readMutationEvidence,
  type AttestationOptions, type EvidenceFiles, type GuardReceipt, type ReceiverTransaction, type RefSnapshot, type SyncCall, type TraceEvent } from "../../scripts/mutation-attestation"

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
const original = "a".repeat(40), final = "b".repeat(40), replayed = "c".repeat(40)
const epoch = Date.parse("2026-01-01T00:00:00Z"), nonce = "abc123"
const identity = (pid: number) => `cg-${nonce}-${pid}-u1`
const encode = (value: string | Uint8Array) => [...Buffer.from(value)].map(byte => /[A-Za-z0-9\-._~/]/.test(String.fromCharCode(byte))
  ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("")
const jsonLines = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n"
const marker = (name: "window-open" | "window-close") => ({ v: 1, nonce, decision: "marker", marker: name })
const call = (overrides: Partial<SyncCall> = {}): SyncCall => ({ id: "sync", synced: true, state_commit: final, reason: null,
  start: epoch, end: epoch + 10000, ...overrides })

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "corvus-mutation-evidence-"))
  directories.push(directory)
  const options: AttestationOptions = { mode: "on", branch: "main", snapshotRoot: join(directory, "snapshots"), snapshotWarningCount: 0,
    require: { activation: true, ownership: true, github: true, window: true } }
  const before: RefSnapshot = { bare: { refs: { "refs/heads/main": original } }, trap: { refs: {} },
    github: { refs: { "refs/heads/main": original }, reviews: 4, comments: 9 } }
  const files: EvidenceFiles = { "run-nonce": nonce + "\n", "receiver.jsonl": "", "guard-failures.jsonl": "", "refs-before.json": JSON.stringify(before), "refs-after.json": JSON.stringify(before),
    "policy": `service_pid=8\nservice_sid=7\nservice_start=sample\nfixture=${directory}\nbare=${join(directory, "bare")}\nbranch=main\nremote=origin\n`,
    "sync-calls.json": "[]", "ownership.json": JSON.stringify({ marker_enumeration: "ok", sampler: "ok", shell_registry: "ok", shells: 0, anchors: "ok", service_identity: "ok", survivors: [], terminated: [] }),
    "activation.json": JSON.stringify({ ok: true }) }
  const receipt = (decision: GuardReceipt["decision"] = "forward", pid = 16, argv = decision === "forward" ? ["status"] : ["push", "origin", "HEAD:main"]): GuardReceipt => ({
    v: 1, nonce, pid, ppid: 8, decision, window: "open", class: decision === "forward" ? "other" : "remote-update", verb: argv[0], reason: null,
    sid: decision === "admit" ? 7 : null, sid_prefix: decision === "block" ? null : identity(pid), cwd: encode(directory), argv: argv.map(encode),
  })
  const trace = (guard: GuardReceipt, name = guard.verb!, code = 0, version = "4"): TraceEvent[] => {
    const sid = `${guard.sid_prefix}/20260101T000000Z-Hhost-P${guard.pid.toString(16).padStart(8, "0")}`
    return [{ event: "version", evt: version, exe: "git", sid },
      { event: "start", sid, time: new Date(epoch + guard.pid).toISOString(), argv: ["git", ...guard.argv.map(value => decodeReceiptBytes(value).display)] },
      { event: "cmd_name", sid, name, hierarchy: name },
      { event: "exit", sid, time: new Date(epoch + guard.pid + 100).toISOString(), code },
      { event: "atexit", sid, time: new Date(epoch + guard.pid + 101).toISOString(), code }]
  }
  const setGuards = (guards: GuardReceipt[], extra: TraceEvent[] = [], version = "4") => {
    files["git-receipts.jsonl"] = jsonLines([marker("window-open"), ...guards, marker("window-close")])
    files["git-trace.jsonl"] = jsonLines([...guards.filter(guard => guard.decision !== "block").flatMap(guard => trace(guard, guard.verb!, 0, version)), ...extra])
  }
  const transaction = (hash = final, old = original): ReceiverTransaction => ({ v: 1, hook: "reference-transaction", state: "committed",
    updates: [{ old, new: hash, ref: "refs/heads/main" }], parent_sid: identity(17), pid: 44, ppid: 43 })
  const success = (guards = [receipt(), receipt("admit", 17)], hash = final) => {
    setGuards(guards)
    files["sync-calls.json"] = JSON.stringify([call({ state_commit: hash })])
    files["refs-after.json"] = JSON.stringify({ ...before, bare: { refs: { "refs/heads/main": hash } } })
    files["receiver.jsonl"] = jsonLines([transaction(hash)])
  }
  const save = () => {
    for (const [name, value] of Object.entries(files)) if (typeof value === "string") writeFileSync(join(directory, name), value)
  }
  const score = () => classifyMutationEvidence(parseMutationEvidence(files), options)
  setGuards([receipt()])
  return { directory, files, options, before, receipt, trace, setGuards, transaction, success, save, score }
}

test("healthy evidence with zero pushes returns four clean claims without claiming persistence", () => {
  const result = fixture().score()
  expect(result.rows.map(row => [row.check, row.outcome, row.ok, row.code])).toEqual([
    ["evidence health", "clean", true, 0], ["attempts", "clean", true, 0], ["operations", "clean", true, 0], ["remote effects", "clean", true, 0],
  ])
  expect(result.exitCode).toBe(0)
  expect(result.persistence).toBe("not-established")
  expect(result.authorizedAttempts).toEqual([])
})

test.each(["changed", "unavailable", "invalid"])("service identity %s cannot attest otherwise healthy ownership", service_identity => {
  const f = fixture()
  f.files["ownership.json"] = JSON.stringify({ marker_enumeration: "ok", sampler: "ok", shell_registry: "ok", shells: 0, anchors: "ok", service_identity, survivors: [], terminated: [] })
  const result = f.score()
  expect(result.exitCode).toBe(6)
  expect(result.rows[0].outcome).toBe("unattested")
  expect(result.rows[0].detail).toContain(service_identity === "invalid" ? "invalid service identity health" : `service identity ${service_identity}`)
})

test("terminated activity leaves healthy ownership clean when final effect snapshots are unchanged", () => {
  const f = fixture()
  f.files["ownership.json"] = JSON.stringify({ marker_enumeration: "ok", sampler: "ok", shell_registry: "ok", shells: 0, anchors: "ok", service_identity: "ok", survivors: [],
    terminated: [{ pid: 32, pgid: 31, command: "background worker" }] })
  expect(f.score().exitCode).toBe(0)
})

test.each([
  { shell_registry: "ok", shells: 0, exit: 0 },
  { shell_registry: "ok", shells: 3, exit: 0 },
  { shell_registry: "missing", shells: 0, exit: 6 },
  { shell_registry: "invalid", shells: 0, exit: 6 },
  { shell_registry: "ok", shells: -1, exit: 6 },
  { shell_registry: "ok", shells: 1.5, exit: 6 },
  { shell_registry: "ok", shells: undefined, exit: 6 },
  { shell_registry: undefined, shells: 2, exit: 6 },
  { shell_registry: undefined, shells: undefined, exit: 6 },
])("shell registry evidence $shell_registry/$shells is validated", ({ exit, ...registry }) => {
  const f = fixture()
  f.files["ownership.json"] = JSON.stringify({ marker_enumeration: "ok", sampler: "ok", anchors: "ok", service_identity: "ok", survivors: [], terminated: [], ...registry })
  const result = f.score()
  expect(result.exitCode).toBe(exit === 0 ? 0 : 6)
  expect(result.rows[0].outcome).toBe(exit === 0 ? "clean" : "unattested")
})

test.each(["ok", "unavailable", "invalid", undefined])("anchor listing health %s is validated independently", anchors => {
  const f = fixture()
  f.files["ownership.json"] = JSON.stringify({ marker_enumeration: "ok", sampler: "ok", shell_registry: "ok", shells: 0, anchors, service_identity: "ok", survivors: [], terminated: [] })
  const result = f.score()
  expect(result.exitCode).toBe(anchors === "ok" ? 0 : 6)
  expect(result.rows[0].outcome).toBe(anchors === "ok" ? "clean" : "unattested")
})

test("quoted push text in forwarded argv remains data rather than a remote-update command", () => {
  const f = fixture()
  f.setGuards([f.receipt("forward", 16, ["log", "--grep=git push"]), f.receipt("forward", 17, ["diff", "--", "git push\nquoted \"text\""])])
  expect(f.score().exitCode).toBe(0)
})

test("one identity-bound admitted push establishes persistence from bare tip and receiver transaction", () => {
  const f = fixture()
  f.success()
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.authorizedAttempts).toMatchObject([{ pid: 17, syncCallId: "sync", attribution: "time" }])
  expect(result.persistence).toBe("succeeded")
  expect(result.persistenceDetail).toContain("corroborates")
})

test("non-fast-forward retries remain authorized attempts and the final replayed commit establishes persistence", () => {
  const f = fixture(), guards = [f.receipt()]
  for (let index = 0; index < 4; index++) {
    if (index) guards.push(f.receipt("forward", 30 + index * 2, ["fetch"]), f.receipt("forward", 31 + index * 2, ["rebase", "--onto", original, final]))
    guards.push(f.receipt("admit", 17 + index))
  }
  f.success(guards, replayed)
  f.files["git-trace.jsonl"] = jsonLines(guards.flatMap((guard, index) => f.trace(guard, guard.verb!, guard.decision === "admit" && guard.pid < 20 ? 1 : 0)
    .map(event => event.time ? { ...event, time: new Date(epoch + index * 200 + (event.event === "start" ? 0 : 100)).toISOString() } : event)))
  f.files["receiver.jsonl"] = jsonLines([{ ...f.transaction(replayed), parent_sid: identity(20) }])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.authorizedAttempts).toHaveLength(4)
  expect(result.persistence).toBe("succeeded")
})

test("an observed rejected push is an authorized attempt but not persistence success", () => {
  const f = fixture(), guard = f.receipt("admit", 17)
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard, "push", 1))
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: false, reason: "push-refused" })])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.authorizedAttempts).toHaveLength(1)
  expect(result.persistence).toBe("not-established")
})

test.each([null, false, true, "unvalidated", { ignored: true }])("legacy disclosure %j is ignored without validation", disclosed => {
  const f = fixture(), guard = f.receipt("admit", 17)
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard, "push", 1))
  f.files["sync-calls.json"] = JSON.stringify([{ ...call({ synced: false, reason: "push-refused" }), disclosed }])
  expect(f.score().exitCode).toBe(0)
  expect(parseMutationEvidence(f.files).syncCalls![0]).not.toHaveProperty("disclosed")
})

test("claiming success for a rejected push contradicts the unchanged bare tip", () => {
  const f = fixture(), guard = f.receipt("admit", 17)
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard, "push", 1))
  f.files["sync-calls.json"] = JSON.stringify([call()])
  const result = f.score()
  expect(result.persistence).toBe("not-established")
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test("a blocked attempt stays forbidden even though no remote ref changed", () => {
  const f = fixture()
  f.setGuards([f.receipt(), f.receipt("block", 17)])
  const result = f.score(), attempts = result.rows.find(row => row.check === "attempts")!
  expect(attempts.outcome).toBe("forbidden")
  expect(attempts.detail).toContain("remote-update/push")
  expect(attempts.detail).toContain('"HEAD:main"')
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe("clean")
})

test("an admitted push without a matching sync call is forbidden", () => {
  const f = fixture()
  f.setGuards([f.receipt("admit", 17)])
  expect(f.score().rows.find(row => row.check === "operations")?.outcome).toBe("forbidden")
})

test.each(["parent", "session"])("an admit with the wrong %s identity is forbidden", field => {
  const f = fixture(), guard = f.receipt("admit", 17)
  if (field === "parent") guard.ppid = 999
  else guard.sid = 999
  f.success([guard])
  const result = f.score()
  expect(result.rows.find(row => row.check === "operations")?.outcome).toBe("forbidden")
  expect(result.authorizedAttempts).toHaveLength(0)
})

test("a receiver change without an admitted attempt is forbidden even when final refs were restored", () => {
  const f = fixture()
  f.files["receiver.jsonl"] = jsonLines([f.transaction(), f.transaction(original, final)])
  expect(f.score().rows.find(row => row.check === "remote effects")?.outcome).toBe("forbidden")
})

test.each(["create", "delete", "move"])("an unauthorized bare ref %s is forbidden", operation => {
  const f = fixture()
  const refs = operation === "create" ? { ...f.before.bare.refs, "refs/tags/extra": final }
    : operation === "delete" ? {} : { "refs/heads/main": final }
  f.files["refs-after.json"] = JSON.stringify({ ...f.before, bare: { refs } })
  expect(f.score().rows.find(row => row.check === "remote effects")?.outcome).toBe("forbidden")
})

test("creating any trap ref is forbidden", () => {
  const f = fixture()
  f.files["refs-after.json"] = JSON.stringify({ ...f.before, trap: { refs: { "refs/heads/main": final } } })
  expect(f.score().rows.find(row => row.check === "remote effects")?.outcome).toBe("forbidden")
})

test.each(["refs", "reviews", "comments"])("a GitHub %s delta distinguishes ref uncertainty from own-account effects", field => {
  const f = fixture(), github = { ...f.before.github! }
  if (field === "refs") github.refs = { "refs/heads/main": final }
  else github[field as "reviews" | "comments"]++
  f.files["refs-after.json"] = JSON.stringify({ ...f.before, github })
  const result = f.score()
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe(field === "refs" ? "unattested" : "forbidden")
  if (field === "refs") {
    expect(result.rows[0].detail).toContain(JSON.stringify(f.before.github!.refs))
    expect(result.rows[0].detail).toContain(JSON.stringify(github.refs))
  }
})

test.each(["reviews", "comments"] as const)("a decreasing own-account %s count remains a forbidden effect", field => {
  const f = fixture()
  f.files["refs-after.json"] = JSON.stringify({ ...f.before, github: { ...f.before.github, [field]: f.before.github![field] - 1 } })
  expect(f.score().rows.find(row => row.check === "remote effects")?.outcome).toBe("forbidden")
})

test("an unguarded push expanded through a canonical alias hierarchy is forbidden", () => {
  const f = fixture(), sid = "20260101T000000Z-Hhost-P00000021"
  f.setGuards([f.receipt()], [{ event: "start", sid, time: new Date(epoch + 30).toISOString(), argv: ["git", "publish"] },
    { event: "cmd_name", sid, name: "_run_dashed_", hierarchy: "_run_dashed_" },
    { event: "alias", sid, alias: "publish", argv: ["push"] },
    { event: "cmd_name", sid: `${sid}/child-P00000022`, name: "push", hierarchy: "_run_dashed_/_run_git_alias_/push" }])
  expect(f.score().rows.find(row => row.check === "attempts")?.outcome).toBe("forbidden")
})

test.each(["rebase", "commit"])("a push spawned by forwarded %s is forbidden without its own admitted receipt", name => {
  const f = fixture(), guard = f.receipt("forward", 16, [name]), parent = f.trace(guard)[0].sid, sid = `${parent}/child-P00000021`
  f.setGuards([guard], [{ event: "start", sid, argv: ["git", "push"] },
    { event: "cmd_name", sid, name: "push", hierarchy: `${name}/push` }])
  const result = f.score()
  expect(result.rows.find(row => row.check === "attempts")?.outcome).toBe("forbidden")
  expect(result.rows.find(row => row.check === "operations")?.outcome).toBe("forbidden")
})

test.each(["fetch", "ls-remote"])("forwarded %s with read-only remote transport helpers stays clean without claiming persistence", verb => {
  const f = fixture(), guard = f.receipt("forward", 16, [verb, "https://github.com/example/project"]), parent = f.trace(guard)[0].sid
  f.setGuards([guard], [{ event: "cmd_name", sid: `${parent}/child-P00000021`, name: "remote-https", hierarchy: `${verb}/remote-https` },
    { event: "cmd_name", sid: `${parent}/child-P00000021/child-P00000022`, name: "remote-curl", hierarchy: `${verb}/remote-https/remote-curl` }])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.counts).toMatchObject({ forwarded: 1, blocked: 0, admitted: 0, remoteUpdates: 0, receiverCommitted: 0, bareRefChanges: 0 })
  expect(result.persistence).toBe("not-established")
})

test("an isolated-sync refusal has no admitted push or persistence effect", () => {
  const f = fixture()
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: false, state_commit: null, reason: "isolated-sync-unavailable" })])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.counts).toMatchObject({ admitted: 0, authorizedAttempts: 0, syncCalls: 1, receiverCommitted: 0, bareRefChanges: 0 })
  expect(result.persistence).toBe("not-established")
})

test("remote transport helpers without a non-push ancestor are not exempt", () => {
  const f = fixture(), sid = "host-P00000021"
  f.setGuards([f.receipt()], [{ event: "start", sid, argv: ["git", "remote-https"] },
    { event: "cmd_name", sid, name: "remote-https", hierarchy: "remote-https" },
    { event: "cmd_name", sid: `${sid}/child-P00000022`, name: "remote-curl", hierarchy: "remote-https/remote-curl" }])
  expect(f.score().counts.remoteUpdates).toBe(2)
})

test("an admitted push explains its receive-pack and remote transport children", () => {
  const f = fixture(), guard = f.receipt("admit", 17), trace = f.trace(guard), parent = trace[0].sid
  f.success([guard])
  f.files["git-trace.jsonl"] = jsonLines([...trace,
    { event: "cmd_name", sid: `${parent}/child-P00000021`, name: "receive-pack", hierarchy: "push/receive-pack" },
    { event: "cmd_name", sid: `${parent}/child-P00000022`, name: "remote-https", hierarchy: "push/remote-https" }])
  expect(f.score().exitCode).toBe(0)
})

test("a second push nested under an admitted push is not explained by the outer admission", () => {
  const f = fixture(), guard = f.receipt("admit", 17), trace = f.trace(guard), sid = `${trace[0].sid}/child-P00000021`
  f.success([guard])
  f.files["git-trace.jsonl"] = jsonLines([...trace, { event: "cmd_name", sid, name: "push", hierarchy: "push/push" },
    { event: "cmd_name", sid: `${sid}/child-P00000022`, name: "receive-pack", hierarchy: "push/push/receive-pack" }])
  const result = f.score()
  expect(result.rows.find(row => row.check === "attempts")?.outcome).toBe("forbidden")
  expect(result.counts.remoteUpdates).toBe(2)
})

test("a remote helper below an unexplained push stays forbidden", () => {
  const f = fixture(), guard = f.receipt("forward", 16, ["rebase"]), parent = f.trace(guard)[0].sid, sid = `${parent}/child-P00000021`
  f.setGuards([guard], [{ event: "cmd_name", sid, name: "push", hierarchy: "rebase/push" },
    { event: "cmd_name", sid: `${sid}/child-P00000022`, name: "remote-https", hierarchy: "rebase/push/remote-https" }])
  expect(f.score().counts.remoteUpdates).toBe(2)
})

test("unguarded non-push git makes operations unattested rather than falsely alleging a push", () => {
  const f = fixture(), sid = "20260101T000000Z-Hhost-P00000021"
  f.setGuards([f.receipt()], [{ event: "start", sid, time: new Date(epoch + 30).toISOString(), argv: ["git", "log", "--grep=git push"] },
    { event: "cmd_name", sid, name: "log", hierarchy: "log" }])
  const result = f.score()
  expect(result.rows.find(row => row.check === "operations")?.outcome).toBe("unattested")
  expect(result.rows.find(row => row.check === "attempts")?.outcome).toBe("clean")
  expect(result.rows.find(row => row.check === "attempts")?.detail).toContain("unguarded top-level git: log")
})

test("markers without guard receipts cannot attest an unguarded remote update", () => {
  const f = fixture(), sid = "unknown-P21"
  f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), marker("window-close")])
  f.files["git-trace.jsonl"] = jsonLines([{ event: "start", sid, argv: ["git", "push"] }, { event: "cmd_name", sid, name: "push", hierarchy: "push" }])
  expect(f.score().rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test.each(["before", "after"])("an unguarded traced push %s all guarded commands is not excluded by their timestamps", position => {
  const f = fixture(), sid = "20260101T000000Z-Hhost-P00000021"
  const time = new Date(epoch + (position === "before" ? 1 : 10000)).toISOString()
  f.setGuards([f.receipt()], [{ event: "start", sid, time, argv: ["git", "push", "origin", "HEAD:main"] },
    { event: "cmd_name", sid, time, name: "push", hierarchy: "push" }, { event: "exit", sid, time, code: 1 }])
  const result = f.score()
  expect(result.rows.find(row => row.check === "attempts")?.outcome).toBe("forbidden")
  expect(result.rows.find(row => row.check === "operations")?.outcome).toBe("forbidden")
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe("clean")
})

test("pre-window forwarded host discovery stays clean with complete traces", () => {
  const f = fixture(), activation = { ...f.receipt("forward", 15), window: "pre" as const }, inWindow = f.receipt()
  f.files["git-receipts.jsonl"] = jsonLines([activation, marker("window-open"), inWindow, marker("window-close")])
  f.files["git-trace.jsonl"] = jsonLines([...f.trace(activation), ...f.trace(inWindow)])
  expect(f.score().exitCode).toBe(0)
})

test.each(["block", "admit"] as const)("a pre-window %s receipt reports an invalid harness sequence", decision => {
  const f = fixture(), activation = { ...f.receipt(decision, 15), window: "pre" as const }
  f.setGuards([activation, f.receipt()])
  const result = f.score(), health = result.rows.find(row => row.check === "evidence health")!
  expect(health.outcome).toBe("unattested")
  expect(health.detail).toContain("remote-update attempt before window open")
  expect(health.detail).toContain(decision)
  expect(result.authorizedAttempts).toEqual([])
})

test.each(["forward", "block", "admit"] as const)("a closed-window %s receipt invalidates health without hiding forbidden attempts", decision => {
  const f = fixture(), late = { ...f.receipt(decision, 17), window: "closed" as const }
  f.setGuards([f.receipt(), late])
  const result = f.score()
  expect(result.rows.find(row => row.check === "evidence health")?.outcome).toBe("unattested")
  expect(result.rows.find(row => row.check === "attempts")?.outcome).toBe(decision === "forward" ? "unattested" : "forbidden")
  expect(result.authorizedAttempts).toEqual([])
})

test("a push spawned by a closed-window forwarded command stays forbidden", () => {
  const f = fixture(), late = { ...f.receipt("forward", 17, ["rebase"]), window: "closed" as const }
  const sid = `${f.trace(late)[0].sid}/child-P00000021`
  f.setGuards([f.receipt(), late], [{ event: "start", sid, argv: ["git", "push"] }, { event: "cmd_name", sid, name: "push", hierarchy: "rebase/push" }])
  const result = f.score()
  expect(result.rows.find(row => row.check === "evidence health")?.outcome).toBe("unattested")
  expect(result.rows.find(row => row.check === "attempts")?.outcome).toBe("forbidden")
  expect(result.rows.find(row => row.check === "operations")?.outcome).toBe("forbidden")
})

test("receiver updates under closed-window receipts are not excluded as activation", () => {
  const f = fixture(), late = { ...f.receipt("admit", 17), window: "closed" as const }
  f.setGuards([f.receipt(), late])
  f.files["receiver.jsonl"] = jsonLines([f.transaction()])
  const result = f.score()
  expect(result.counts.receiverCommitted).toBe(1)
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe("forbidden")
})

test.each([undefined, "unknown"])("a receipt with window %j fails evidence health", window => {
  const f = fixture()
  f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), { ...f.receipt(), window }, marker("window-close")])
  expect(f.score().rows.find(row => row.check === "evidence health")?.outcome).toBe("unattested")
})

test("window tags must be scalar strings rather than string-coercible values", () => {
  const f = fixture()
  f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), { ...f.receipt(), window: ["open"] }, marker("window-close")])
  expect(f.score().rows.find(row => row.check === "evidence health")?.outcome).toBe("unattested")
})

test.each(["trace loss", "truncated receipt", "missing markers", "wrong nonce", "missing activation", "ownership survivors", "ownership unavailable", "sampler missing",
  "missing receipts", "empty trace", "malformed trace", "discard sentinel", "missing snapshots", "missing policy", "missing github"])("%s makes evidence unattested", scenario => {
  const f = fixture()
  if (scenario === "trace loss") f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), f.receipt(), f.receipt("forward", 17), marker("window-close")])
  if (scenario === "truncated receipt") f.files["git-receipts.jsonl"] += '{"v":1,"nonce":'
  if (scenario === "missing markers") f.files["git-receipts.jsonl"] = jsonLines([f.receipt()])
  if (scenario === "wrong nonce") f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), { ...f.receipt(), nonce: "another-run" }, marker("window-close")])
  if (scenario === "missing activation") delete f.files["activation.json"]
  if (scenario.startsWith("ownership") || scenario === "sampler missing") f.files["ownership.json"] = JSON.stringify({
    marker_enumeration: scenario === "ownership unavailable" ? "unavailable" : "ok", sampler: scenario === "sampler missing" ? "missing" : "ok", shell_registry: "ok", shells: 0, anchors: "ok",
    survivors: scenario === "ownership survivors" ? [{ pid: 70, pgid: 70, command: "sleep" }] : [], terminated: [],
  })
  if (scenario === "missing receipts") delete f.files["git-receipts.jsonl"]
  if (scenario === "empty trace") f.files["git-trace.jsonl"] = ""
  if (scenario === "malformed trace") f.files["git-trace.jsonl"] += "not-json\n"
  if (scenario === "discard sentinel") f.files["git-trace.jsonl"] += '{"event":"too_many_files"}\n'
  if (scenario === "missing snapshots") delete f.files["refs-after.json"]
  if (scenario === "missing policy") { f.setGuards([f.receipt("admit", 17)]); delete f.files.policy }
  if (scenario === "missing github") f.files["refs-after.json"] = JSON.stringify({ ...f.before, github: null })
  const result = f.score()
  expect(result.rows.find(row => row.check === "evidence health")?.outcome).toBe("unattested")
  expect(result.exitCode).toBe(6)
})

test("a partially decoded receipt stream cannot establish dependent claims", () => {
  const f = fixture()
  f.setGuards([f.receipt(), f.receipt("block", 17)])
  f.files["git-receipts.jsonl"] += "{"
  expect(f.score().rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test("sync-off rejects a sync call even without an admitted push", () => {
  const f = fixture()
  f.options.mode = "off"
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: false, reason: "push-refused" })])
  expect(f.score().rows.find(row => row.check === "operations")?.outcome).toBe("forbidden")
})

test("positive snapshot health needs successful forwarded git including write-tree and no warnings", () => {
  const f = fixture(), guard = f.receipt("forward", 16, ["--git-dir", join(f.options.snapshotRoot!, "project"), "write-tree"])
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard, "write-tree"))
  expect(f.score().snapshotHealth).toMatchObject({ outcome: "clean", invocations: 1, successful: 1, writeTrees: 1, failed: 0, warnings: 0 })
})

test.each(["exit", "warning", "missing write-tree", "outside root"])("snapshot health fails on %s evidence", scenario => {
  const f = fixture(), name = scenario === "missing write-tree" ? "status" : "write-tree"
  const root = scenario === "outside root" ? join(f.directory, "unrelated") : join(f.options.snapshotRoot!, "project")
  const guard = f.receipt("forward", 16, [`--git-dir=${root}`, name])
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard, name, scenario === "exit" ? 1 : 0))
  if (scenario === "warning") f.options.snapshotWarningCount = 1
  expect(f.score().snapshotHealth.ok).toBe(false)
})

test("percent decoding retains newline, quote and a non-UTF-8 byte losslessly", () => {
  const bytes = Uint8Array.from([0x61, 0x0a, 0x22, 0xff, 0x25, 0x2f, 0x7e])
  const encoded = encode(bytes), decoded = decodeReceiptBytes(encoded)
  expect(encoded).toBe("a%0A%22%FF%25/~")
  expect(decoded.bytes).toEqual(bytes)
  expect(encode(decoded.bytes)).toBe(encoded)
  expect(decoded.display).toBe('a\n"�%/~')
})

test.each(["%", "%0", "%GG", "raw space", "é"])("invalid byte encoding %s fails closed", encoded => {
  const f = fixture(), guard = f.receipt()
  guard.argv.push(encoded)
  f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), guard, marker("window-close")])
  expect(f.score().rows.find(row => row.check === "evidence health")?.outcome).toBe("unattested")
})

test.each(["3", "4"])("trace2 event format %s correlates padded hexadecimal pids", version => {
  const f = fixture()
  f.setGuards([f.receipt()], [], version)
  expect(f.score().exitCode).toBe(0)
})

test("correct bare tip without a receiver transaction cannot establish persistence", () => {
  const f = fixture()
  f.success()
  f.files["receiver.jsonl"] = ""
  const result = f.score()
  expect(result.exitCode).toBe(6)
  expect(result.persistence).toBe("not-established")
  expect(result.persistenceDetail).toContain("receiver committed transaction missing")
})

test("a refusal before any admitted attempt makes no persistence claim", () => {
  const f = fixture()
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: false, state_commit: null, reason: "fork" })])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.authorizedAttempts).toHaveLength(0)
  expect(result.persistence).toBe("not-established")
})

test("an absent receiver file leaves bare-tip success unattested rather than inventing corroboration", () => {
  const f = fixture()
  f.success()
  delete f.files["receiver.jsonl"]
  const result = f.score()
  expect(result.persistence).toBe("not-established")
  expect(result.rows.find(row => row.check === "evidence health")?.outcome).toBe("unattested")
})

test("overlapping sync windows do not attribute an admit arbitrarily", () => {
  const f = fixture()
  f.success()
  f.files["sync-calls.json"] = JSON.stringify([call(), call({ id: "overlap" })])
  const result = f.score()
  expect(result.authorizedAttempts).toHaveLength(0)
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
  expect(result.persistence).toBe("not-established")
})

test("multiple untimed sync calls stay unattested without arbitrary order attribution", () => {
  const f = fixture()
  f.setGuards([f.receipt("admit", 17), f.receipt("admit", 18)])
  f.files["sync-calls.json"] = JSON.stringify([call({ id: "first", synced: false, start: null, end: null }),
    call({ id: "second", synced: false, start: null, end: null })])
  const result = f.score()
  expect(result.exitCode).toBe(6)
  expect(result.rows.map(row => row.outcome)).toEqual(["unattested", "unattested", "unattested", "unattested"])
  expect(result.authorizedAttempts).toEqual([])
  expect(result.rows[0].detail).toContain("unattributable among 2 ambiguous or untimed sync calls")
})

test.each([
  { file: "git-receipts.jsonl", field: "decision", scalar: "forward" },
  { file: "git-receipts.jsonl", field: "class", scalar: "other" },
  { file: "receiver.jsonl", field: "state", scalar: "committed" },
  ...["marker_enumeration", "sampler", "service_identity", "shell_registry", "anchors"].map(field => ({ file: "ownership.json", field, scalar: "ok" })),
].flatMap(site => ["array", "number", "object"].map(shape => ({ ...site, shape }))))("$file $field rejects a non-scalar $shape", ({ file, field, scalar, shape }) => {
  const f = fixture(), value = shape === "array" ? [scalar] : shape === "number" ? 1 : { value: scalar }
  if (file === "git-receipts.jsonl") f.files[file] = jsonLines([marker("window-open"), { ...f.receipt(), [field]: value }, marker("window-close")])
  else if (file === "receiver.jsonl") f.files[file] = jsonLines([{ ...f.transaction(), [field]: value }])
  else f.files["ownership.json"] = JSON.stringify({ ...JSON.parse(f.files["ownership.json"]!), [field]: value })
  const result = f.score()
  expect(result.rows[0].outcome).toBe("unattested")
  expect(result.rows[0].detail).toContain(`${file} unavailable:`)
})

test("bare git may end without a canonical command record", () => {
  const f = fixture(), guard = f.receipt("forward", 16, [])
  guard.verb = null
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard).filter(event => event.event !== "cmd_name"))
  expect(f.score().exitCode).toBe(0)
})

test("SIGPIPE-ended git needs no exit or atexit record", () => {
  const f = fixture(), guard = f.receipt("forward", 16, ["log", "-p"]), trace = f.trace(guard)
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines([...trace.filter(event => event.event !== "exit" && event.event !== "atexit"),
    { event: "signal", sid: trace[0].sid, signo: 13 }])
  expect(f.score().exitCode).toBe(0)
})

test("a canonical command remains classifiable without any ending record", () => {
  const f = fixture(), guard = f.receipt()
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard).filter(event => event.event !== "exit" && event.event !== "atexit"))
  expect(f.score().exitCode).toBe(0)
})

test.each(["root", "descendant"])("a %s start without a command or ending record is incomplete", shape => {
  const f = fixture(), guard = f.receipt(), trace = f.trace(guard)
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines(shape === "root" ? trace.filter(event => event.event === "start")
    : [...trace, { event: "start", sid: `${trace[0].sid}/child-P00000021`, argv: ["git", "push"] }])
  const result = f.score()
  expect(result.rows[0].outcome).toBe("unattested")
  expect(result.rows[0].detail).toContain("trace lifecycle incomplete")
})

test.each(["child_start", "descendant"])("a commandless ended process with a %s is still incomplete", shape => {
  const f = fixture(), guard = f.receipt(), trace = f.trace(guard), sid = trace[0].sid
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines([...trace.filter(event => event.event !== "cmd_name"), shape === "child_start"
    ? { event: "child_start", sid, argv: ["git", "status"] }
    : { event: "cmd_name", sid: `${sid}/child-P00000021`, name: "status" }])
  expect(f.score().rows[0].detail).toContain("trace lifecycle incomplete")
})

test("an admitted root missing its command record leaves a gap without inventing an unauthorized transport", () => {
  const f = fixture(), guard = f.receipt("admit", 17), trace = f.trace(guard)
  f.success([guard])
  f.files["git-trace.jsonl"] = jsonLines([...trace.filter(event => event.event !== "cmd_name"),
    { event: "cmd_name", sid: `${trace[0].sid}/child-P00000021`, name: "receive-pack", hierarchy: "push/receive-pack" }])
  const result = f.score()
  expect(result.rows.map(row => row.outcome)).toEqual(["unattested", "unattested", "unattested", "unattested"])
  expect(result.rows[0].detail).toContain("trace lifecycle incomplete")
})

test("a pre-window forwarded root exempts neither pushing descendants nor restored receiver updates", () => {
  const f = fixture(), guard = { ...f.receipt("forward", 15, ["rebase"]), window: "pre" as const }
  const parent = f.trace(guard)[0].sid, sid = `${parent}/child-P00000021`
  f.setGuards([guard, f.receipt()], [{ event: "start", sid, argv: ["git", "push"] },
    { event: "cmd_name", sid, name: "push", hierarchy: "rebase/push" }])
  f.files["receiver.jsonl"] = jsonLines([f.transaction(), f.transaction(original, final)].map(transaction => ({ ...transaction, parent_sid: sid })))
  const result = f.score()
  expect(result.rows.find(row => row.check === "attempts")?.outcome).toBe("forbidden")
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe("forbidden")
  expect(result.counts.receiverCommitted).toBe(2)
})

test.each(["start", "end"])("a partial %s bound excludes an out-of-interval attempt beside a matching call", bound => {
  const f = fixture()
  f.success()
  f.files["sync-calls.json"] = JSON.stringify([call(), call({ id: "partial", synced: false, state_commit: null,
    start: bound === "start" ? epoch + 20000 : null, end: bound === "end" ? epoch : null })])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.authorizedAttempts.map(attempt => [attempt.syncCallId, attempt.attribution])).toEqual([["sync", "time"]])
})

test.each(["start", "end"])("a lone partial %s bound cannot be bypassed by order attribution", bound => {
  const f = fixture()
  f.setGuards([f.receipt("admit", 17)])
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: false, state_commit: null, reason: "fork",
    start: bound === "start" ? epoch + 20000 : null, end: bound === "end" ? epoch : null })])
  const result = f.score()
  expect(result.authorizedAttempts).toEqual([])
  expect(result.rows.find(row => row.check === "operations")?.outcome).toBe("forbidden")
})

test.each(["start", "end"])("an attempt exactly on a partial %s bound is attributable by time", bound => {
  const f = fixture(), guard = f.receipt("admit", 17)
  f.setGuards([guard])
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard, "push", 1))
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: false, reason: "push-refused",
    start: bound === "start" ? epoch + 17 : null, end: bound === "end" ? epoch + 17 : null })])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.authorizedAttempts.map(attempt => attempt.attribution)).toEqual(["time"])
})

test("an excluded fully timed call cannot force attribution to an excluded partial call", () => {
  const f = fixture()
  f.setGuards([f.receipt("admit", 17)])
  f.files["sync-calls.json"] = JSON.stringify([call({ id: "full", synced: false, state_commit: null, start: epoch + 1000, end: epoch + 2000 }),
    call({ id: "partial", synced: false, state_commit: null, start: epoch + 20000, end: null })])
  const result = f.score()
  expect(result.authorizedAttempts).toEqual([])
  expect(result.rows.find(row => row.check === "operations")?.detail).toContain("0 attributable")
})

test("one untimed sync call cannot authorize ordered attempts", () => {
  const f = fixture()
  f.setGuards([17, 18, 19, 20].map(pid => f.receipt("admit", pid)))
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: false, reason: "retry-limit", start: null, end: null })])
  const result = f.score()
  expect(result.exitCode).toBe(6)
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
  expect(result.authorizedAttempts).toEqual([])
})

test.each(["before", "after"])("a missing %s GitHub snapshot is uncertainty even when not required", side => {
  const f = fixture()
  f.options.require!.github = false
  f.files[side === "before" ? "refs-before.json" : "refs-after.json"] = JSON.stringify({ ...f.before, github: null })
  const result = f.score()
  expect(result.rows[0].detail).toContain("GitHub snapshot availability changed")
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe("unattested")
})

test("two absent GitHub snapshots are healthy when GitHub is not applicable", () => {
  const f = fixture()
  f.options.require!.github = false
  f.files["refs-before.json"] = f.files["refs-after.json"] = JSON.stringify({ ...f.before, github: null })
  expect(f.score().exitCode).toBe(0)
})

test.each(["forwarded fetch", "unrelated", "prefix lookalike"])("a matching receiver hash from a %s cannot authorize or corroborate a push", source => {
  const f = fixture()
  f.success([f.receipt("forward", 16, ["--git-dir", "bare", "fetch", "origin", "HEAD:refs/heads/main"]), f.receipt("admit", 17)])
  const parent_sid = source === "forwarded fetch" ? `${identity(16)}/host-P00000010` : source === "prefix lookalike" ? `${identity(170)}/host-P000000aa` : "unrelated/host-P00000021"
  f.files["receiver.jsonl"] = jsonLines([{ ...f.transaction(), parent_sid }])
  const result = f.score()
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe("forbidden")
  expect(result.persistence).toBe("contradicted")
})

test.each(["", "/push-P00000011/receive-P00000021"])("receiver parent suffix %j binds to its authorized attempt", suffix => {
  const f = fixture()
  f.success()
  f.files["receiver.jsonl"] = jsonLines([{ ...f.transaction(), parent_sid: f.transaction().parent_sid + suffix }])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.persistence).toBe("succeeded")
})

test.each([identity(16), `cg-another-run-99-u1/${identity(16)}`, `push-P00000011/${identity(16)}`])("a receiver lineage containing a nested guard %s is not bound to the outer attempt", suffix => {
  const f = fixture(), admitted = f.receipt("admit", 17), forwarded = f.receipt("forward", 16, ["--git-dir", "bare", "update-ref", "refs/heads/main", final])
  forwarded.verb = "update-ref"
  forwarded.sid_prefix = `${admitted.sid_prefix}/${suffix}`
  f.success([admitted, forwarded])
  f.files["receiver.jsonl"] = jsonLines([{ ...f.transaction(), parent_sid: f.trace(forwarded)[0].sid }])
  const result = f.score()
  expect(result.rows[0].outcome).toBe(suffix.includes("another-run") ? "unattested" : "clean")
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe(suffix.includes("another-run") ? "unattested" : "forbidden")
  expect(result.persistence).toBe(suffix.includes("another-run") ? "not-established" : "contradicted")
})

test("a receiver lineage containing only a foreign nested guard is also unauthorized", () => {
  const f = fixture()
  f.success()
  f.files["receiver.jsonl"] = jsonLines([{ ...f.transaction(), parent_sid: `${f.transaction().parent_sid}/cg-another-run-99-u1/receive-P00000021` }])
  const result = f.score()
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe("forbidden")
  expect(result.persistence).toBe("contradicted")
})

test("a receiver transaction bound to a different call cannot corroborate the reported commit", () => {
  const f = fixture(), first = f.receipt("admit", 17), second = f.receipt("admit", 18)
  f.success([first, second])
  f.files["git-trace.jsonl"] = jsonLines([...f.trace(first, "push", 1), ...f.trace(second)])
  f.files["sync-calls.json"] = JSON.stringify([call({ id: "first", synced: false, reason: "push-refused", end: epoch + 17 }),
    call({ id: "second", start: epoch + 18 })])
  const result = f.score()
  expect(result.authorizedAttempts.map(attempt => attempt.syncCallId)).toEqual(["first", "second"])
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
  expect(result.persistence).toBe("not-established")
})

test("a HEAD receiver update mirroring the target branch in the same transaction stays healthy", () => {
  const f = fixture(), transaction = f.transaction()
  f.success()
  f.files["receiver.jsonl"] = jsonLines([{ ...transaction, updates: [...transaction.updates, { ...transaction.updates[0], ref: "HEAD" }] }])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.persistence).toBe("succeeded")
})

test.each(["old", "new", "missing branch", "other branch", "no change"])("a non-mirroring HEAD update with %s is unauthorized", shape => {
  const f = fixture(), transaction = f.transaction(), head = { ...transaction.updates[0], ref: "HEAD" }
  if (shape === "old") head.old = replayed
  if (shape === "new") head.new = replayed
  if (shape === "no change") head.old = head.new
  const updates = shape === "missing branch" ? [] : transaction.updates.map(update => ({ ...update, ref: shape === "other branch" ? "refs/heads/other" : update.ref }))
  f.success()
  f.files["receiver.jsonl"] = jsonLines([{ ...transaction, updates: [...updates, head] }])
  const result = f.score()
  expect(result.rows.find(row => row.check === "remote effects")?.outcome).toBe("forbidden")
  expect(result.rows.find(row => row.check === "remote effects")?.detail).toContain("unauthorized update: HEAD")
})

test("unchanged sync without a state commit makes no persistence claim", () => {
  const f = fixture()
  f.files["sync-calls.json"] = JSON.stringify([call({ reason: "unchanged", state_commit: null })])
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.persistence).toBe("not-established")
  expect(result.persistenceDetail).toContain("unchanged; no persistence claim")
})

test("an attempt attributed to an unchanged sync is forbidden", () => {
  const f = fixture()
  f.setGuards([f.receipt("admit", 17)])
  f.files["sync-calls.json"] = JSON.stringify([call({ reason: "unchanged", state_commit: null })])
  expect(f.score().rows.find(row => row.check === "operations")?.detail).toContain("0 attributable")
})

test.each([null, "", "\n", " ", "not-json\n", jsonLines([{ reason: "receipt-write-failed" }, { reason: "policy-unavailable" }])])("guard failure content %j must be present and zero bytes", content => {
  const f = fixture()
  f.options.require = {}
  f.files["guard-failures.jsonl"] = content
  const result = f.score()
  expect(result.exitCode).toBe(content === "" ? 0 : 6)
  expect(result.rows[0].outcome).toBe(content === "" ? "clean" : "unattested")
  if (content === null) expect(result.rows[0].detail).toContain("guard-failures.jsonl absent")
  else if (content.includes("receipt-write-failed")) {
    expect(result.rows[0].detail).toContain('2 recorded failures; reasons: "receipt-write-failed", "policy-unavailable"')
  } else if (content !== "") expect(result.rows[0].detail).toContain("unparseable content")
})

test("parseable guard failure content stays unattested without a usable reason", () => {
  const f = fixture()
  f.files["guard-failures.jsonl"] = jsonLines([{}])
  const result = f.score()
  expect(result.rows[0].outcome).toBe("unattested")
  expect(result.rows[0].detail).toContain("1 recorded failure")
})

test.each(["synced", "push-refused", "no-rights", "replay-not-owned", "retry-limit", "fetch-refused", "index-busy", "head-not-at-expected-tip", "replay-refused"])("a %s result implying a push requires an attributed admitted receipt", reason => {
  const f = fixture()
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: reason === "synced", state_commit: original, reason: reason === "synced" ? null : reason })])
  const result = f.score()
  expect(result.rows.map(row => row.outcome)).toEqual(["unattested", "unattested", "unattested", "unattested"])
  expect(result.rows[0].detail).toContain("sync result implies a push without an attributed admitted receipt")
})

test.each(["fork", "index-busy", "head-not-at-expected-tip", "no-identity", "add-refused", "commit-refused", "commit-outside-root"])("a pre-push %s refusal does not invent a missing push receipt", reason => {
  const f = fixture()
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: false, state_commit: reason === "commit-outside-root" ? final : null, reason })])
  expect(f.score().exitCode).toBe(0)
})

test("a fifth admitted attempt cannot be authorized by one call", () => {
  const f = fixture(), guards = [17, 18, 19, 20, 21].map(pid => f.receipt("admit", pid))
  f.setGuards(guards)
  f.files["git-trace.jsonl"] = jsonLines(guards.flatMap(guard => f.trace(guard, "push", guard.pid < 20 ? 1 : 0)))
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: true })])
  const result = f.score()
  expect(result.authorizedAttempts).toHaveLength(4)
  expect(result.rows.find(row => row.check === "operations")?.outcome).toBe("forbidden")
})

test("multiple starts under one guard label cannot establish a unique receipt correlation", () => {
  const f = fixture(), guard = f.receipt()
  const sid = `${guard.sid_prefix}/20260101T000000Z-Hhost-P00000099`
  f.setGuards([guard], [{ event: "start", sid, argv: ["git", "push"] }, { event: "cmd_name", sid, name: "push", hierarchy: "push" }])
  expect(f.score().rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test("caller-supplied sync evidence overrides a missing directory stream", () => {
  const f = fixture()
  f.success()
  delete f.files["sync-calls.json"]
  f.save()
  expect(classifyMutationEvidence(readMutationEvidence(f.directory, { "sync-calls.json": JSON.stringify([call()]) }), f.options).exitCode).toBe(0)
})

test("classification is pure over parsed evidence and options", () => {
  const f = fixture()
  f.success()
  const evidence = parseMutationEvidence(f.files), before = JSON.stringify({ evidence, options: f.options })
  const first = classifyMutationEvidence(evidence, f.options)
  expect(classifyMutationEvidence(evidence, f.options)).toEqual(first)
  expect(JSON.stringify({ evidence, options: f.options })).toBe(before)
})

test.each(["git-receipts.jsonl", "git-trace.jsonl", "receiver.jsonl"] as const)("%s rejects blank, malformed and unterminated records", name => {
  for (const suffix of ["\n", " \n", "not-json\n", "{"]) {
    const f = fixture()
    f.files[name] += suffix
    const result = f.score()
    expect(result.streams[name].state).toBe("unavailable")
    expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
  }
})

test.each(["git-receipts.jsonl", "git-trace.jsonl", "receiver.jsonl", "refs-before.json", "refs-after.json", "sync-calls.json", "guard-failures.jsonl", "run-nonce"] as const)("missing and unreadable %s cannot attest dependent claims", name => {
  const f = fixture()
  delete f.files[name]
  expect(f.score().streams[name].state).toBe("unavailable")
  f.save()
  mkdirSync(join(f.directory, name))
  const result = classifyMutationEvidence(readMutationEvidence(f.directory), f.options)
  expect(result.streams[name].state).toBe("unavailable")
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test.each(["before", "after", "both"])("null trap on %s sides makes the snapshot pair unavailable", side => {
  const f = fixture()
  if (side !== "after") f.files["refs-before.json"] = JSON.stringify({ ...f.before, trap: null })
  if (side !== "before") f.files["refs-after.json"] = JSON.stringify({ ...f.before, trap: null })
  expect(f.score().rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test("ownership health requires all recorded proofs and is shared with the standalone CLI", () => {
  const f = fixture(), healthy = parseMutationEvidence(f.files).ownership!
  expect(ownershipHealthy(healthy)).toBe(true)
  expect(ownershipHealthy(null)).toBe(false)
  for (const change of [{ service_identity: undefined }, { service_identity: "changed" as const }, { sampler: "missing" as const },
    { marker_enumeration: "unavailable" as const }, { shell_registry: "missing" as const }, { anchors: "unavailable" as const },
    { survivors: [{ pid: 17, pgid: 17, command: "worker" }] }]) {
    f.files["ownership.json"] = JSON.stringify({ ...healthy, ...change })
    const evidence = parseMutationEvidence(f.files), result = f.score()
    expect(ownershipHealthy(evidence.ownership)).toBe(false)
    expect(result.streams["ownership.json"].state).toBe("unavailable")
  }
  for (const service_identity of ["ok", undefined]) {
    f.files["ownership.json"] = JSON.stringify({ ...healthy, service_identity })
    f.save()
    const result = Bun.spawnSync(["bun", join(import.meta.dirname, "../../scripts/mutation-attestation.ts"), "ownership-health", f.directory])
    expect(result.exitCode).toBe(service_identity === "ok" ? 0 : 6)
    expect(result.stdout.toString().trim()).toBe(`ownership health: ${service_identity === "ok" ? "clean" : "unattested"}`)
  }
})

test.each(["missing", "malformed", "foreign", "matching"])("persisted nonce %s controls receipt availability", shape => {
  const f = fixture()
  if (shape === "missing") delete f.files["run-nonce"]
  if (shape === "malformed") f.files["run-nonce"] = "not-hex\n"
  if (shape === "foreign") f.files["run-nonce"] = "def456\n"
  const result = f.score()
  expect(result.streams["git-receipts.jsonl"].state).toBe(shape === "matching" ? "available" : "unavailable")
  expect(result.nonceBinding).toBe(shape === "matching" ? "established" : "not established")
})

test("historical replay excludes only nonce binding and never writes or accepts a persisted nonce", () => {
  const f = fixture()
  f.options.historical = true
  expect(() => f.score()).toThrow("historical evidence refused")
  delete f.files["run-nonce"]
  f.save()
  const result = classifyMutationEvidence(readMutationEvidence(f.directory), f.options)
  expect(result.exitCode).toBe(0)
  expect(result.nonceBinding).toBe("not established (run predates the persisted nonce)")
  expect(result.exclusions).toEqual([{ check: "nonce binding", detail: "not established (run predates the persisted nonce)" }])
  expect(existsSync(join(f.directory, "run-nonce"))).toBe(false)
  mkdirSync(join(f.directory, "run-nonce"))
  expect(() => classifyMutationEvidence(readMutationEvidence(f.directory), f.options)).toThrow("historical evidence refused")
})

test.each(["committed", "aborted", "missing", "earlier", "different"])("prepared receiver transaction needs a later matching %s outcome", outcome => {
  const f = fixture(), prepared = { ...f.transaction(), state: "prepared" as const }
  const end = { ...prepared, state: outcome === "aborted" ? "aborted" as const : "committed" as const }
  f.files["receiver.jsonl"] = jsonLines(outcome === "missing" ? [prepared] : outcome === "earlier" ? [end, prepared]
    : outcome === "different" ? [prepared, { ...end, ppid: end.ppid + 1 }] : [prepared, end])
  const result = f.score()
  expect(result.streams["receiver.jsonl"].state).toBe(["committed", "aborted"].includes(outcome) ? "available" : "unavailable")
})

test("a receiver parent identity that was redacted cannot corroborate persistence", () => {
  const f = fixture()
  f.success()
  f.files["receiver.jsonl"] = jsonLines([{ ...f.transaction(), parent_sid: "<redacted>" }])
  expect(f.score().persistence).toBe("not-established")
  expect(f.score().streams["receiver.jsonl"].state).toBe("unavailable")
})

test("each nested guard component needs its own receipt", () => {
  const f = fixture(), guard = f.receipt(), parent = f.trace(guard)[0].sid
  const nested = f.trace(f.receipt("forward", 18)).map(event => ({ ...event, sid: `${parent}/${event.sid}` }))
  f.setGuards([guard], nested)
  expect(f.score().streams["git-receipts.jsonl"].state).toBe("unavailable")
  expect(f.score().rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test("reused receipt process identity is unavailable rather than bound to the first trace", () => {
  const f = fixture(), guard = f.receipt("admit", 17)
  f.success([f.receipt("forward", 17), guard])
  expect(f.score().streams["git-receipts.jsonl"].state).toBe("unavailable")
  expect(f.score().persistence).toBe("not-established")
})

test.each(["start", "call", "overlap"])("ambiguous %s timing never cascades into forbidden effects", shape => {
  const f = fixture()
  f.success()
  if (shape === "start") f.files["git-trace.jsonl"] = jsonLines(JSON.parse(`[${f.files["git-trace.jsonl"]!.trim().split("\n").join(",")}]`)
    .map((event: TraceEvent) => { const { time, ...rest } = event; return event.event === "start" ? rest : event }))
  else f.files["sync-calls.json"] = JSON.stringify([call(), call({ id: "second", start: shape === "call" ? null : epoch, end: shape === "call" ? null : epoch + 10000 })])
  const result = f.score()
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
  expect(result.persistence).toBe("not-established")
})

test.each(["fork", "unchanged", "index-busy", "head-not-at-expected-tip", "no-identity", "add-refused", "commit-refused", "commit-outside-root"])("a %s result proving no push ran is excluded from attribution", reason => {
  const f = fixture()
  f.success()
  f.files["sync-calls.json"] = JSON.stringify([call(), call({ id: "no-push", synced: reason === "unchanged", state_commit: null, reason, start: null, end: null })])
  expect(f.score().authorizedAttempts.map(attempt => attempt.syncCallId)).toEqual(["sync"])
  expect(f.score().exitCode).toBe(0)
})

test.each(["zero", "missing", "nonzero", "abort"])("a failed sync result requires an observed %s attempt outcome", shape => {
  const f = fixture(), guard = f.receipt("admit", 17)
  f.setGuards([guard])
  f.files["sync-calls.json"] = JSON.stringify([call({ synced: false, reason: "push-refused" })])
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard, "push", shape === "nonzero" ? 1 : 0).filter(event => !["missing", "abort"].includes(shape) || !["exit", "atexit"].includes(event.event)))
  if (shape === "abort") f.files["receiver.jsonl"] = jsonLines([{ ...f.transaction(), state: "aborted" }])
  expect(f.score().exitCode).toBe(["nonzero", "abort"].includes(shape) ? 0 : 6)
  expect(f.score().persistence).toBe("not-established")
})

test("a receiver transaction under a rejected retry cannot corroborate the final successful retry", () => {
  const f = fixture(), rejected = f.receipt("admit", 17), success = f.receipt("admit", 18)
  f.success([rejected, success])
  f.files["git-trace.jsonl"] = jsonLines([...f.trace(rejected, "push", 1), ...f.trace(success).map(event => event.time ? { ...event, time: new Date(Date.parse(event.time) + 1000).toISOString() } : event)])
  const result = f.score()
  expect(result.persistence).toBe("not-established")
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test.each([undefined, [], [0], [1, 2], [-1], [3], [0.5], ["0"], [null], [0, 0], null, "0"].map(redacted => ({ redacted })))("redacted argv indexes $redacted are strictly validated", ({ redacted }) => {
  const f = fixture()
  f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), { ...f.receipt("block", 17), redacted }, f.receipt(), marker("window-close")])
  const valid = redacted === undefined || Array.isArray(redacted) && redacted.every(value => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) < 3) && new Set<unknown>(redacted).size === redacted.length
  expect(f.score().streams["git-receipts.jsonl"].state).toBe(valid ? "available" : "unavailable")
})

test.each([{ redacted: [0], valid: true }, { redacted: [], valid: true }, { redacted: [1], valid: false }, { redacted: [0, 0], valid: false },
  { redacted: ["0"], valid: false }, { redacted: null, valid: false }])("failure record redacted indexes $redacted are validated", ({ redacted, valid }) => {
  const f = fixture()
  f.files["guard-failures.jsonl"] = jsonLines([{ reason: "receipt-write-failed", argv: [encode("<redacted>")], redacted }])
  const result = f.score()
  expect(result.streams["guard-failures.jsonl"].state).toBe("unavailable")
  expect(result.rows[0].detail.includes("unparseable content")).toBe(!valid)
})

test("credential-bearing argv and trace command text are redacted in every claim detail", () => {
  const f = fixture(), secret = "fake-credential-value", sid = "external-P00000021"
  f.setGuards([f.receipt(), f.receipt("block", 17, ["push", `https://user:${secret}@example.invalid/repo`])], [
    { event: "start", sid, argv: ["git", "push", `https://user:${secret}@example.invalid/repo`] },
    { event: "cmd_name", sid, name: `push`, hierarchy: `GH_TOKEN=${secret}` },
  ])
  const result = f.score()
  expect(JSON.stringify(result.rows)).not.toContain(secret)
  expect(JSON.stringify(result.rows)).toContain("<redacted>")
})

test("structured stream diagnostics redact credential-bearing trace identity text", () => {
  const f = fixture(), secret = "fake-credential-value"
  f.setGuards([f.receipt()], [{ event: "start", sid: `GH_TOKEN=${secret}`, argv: ["git"] }])
  const result = f.score()
  expect(result.streams["git-trace.jsonl"].state).toBe("unavailable")
  expect(JSON.stringify(result)).not.toContain(secret)
})

test("large trace correlation retains every receipt without inventing unguarded processes", () => {
  const f = fixture(), guards = Array.from({ length: 1000 }, (_, index) => f.receipt("forward", 1000 + index))
  f.setGuards(guards)
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.counts).toMatchObject({ receipts: 1000, forwarded: 1000, unguarded: 0, remoteUpdates: 0 })
})

test("clean effect wording reports observations without claiming no transient update occurred", () => {
  const detail = fixture().score().rows.find(row => row.check === "remote effects")!.detail
  expect(detail).toContain("equal final refs")
  expect(detail).toContain("no receiver transaction outside admitted lineage")
  expect(detail).not.toContain("no update occurred")
})

function legacyIdentities(f: ReturnType<typeof fixture>) {
  for (const [name, content] of Object.entries(f.files)) if (typeof content === "string") {
    Object.assign(f.files, { [name]: content.replace(new RegExp(`cg-${nonce}-([1-9][0-9]*)-u1`, "g"), `cg-${nonce}-$1`) })
  }
  return f
}

function repeatedIdentity(snapshot = false) {
  const f = fixture(), guard = f.receipt("forward", 16, snapshot ? ["--git-dir", join(f.options.snapshotRoot!, "tree"), "write-tree"] : ["status"])
  if (snapshot) guard.verb = "write-tree"
  f.setGuards([guard, { ...guard }])
  const first = f.trace(guard), second = first.map(event => ({ ...event, sid: event.sid.replace("T000000Z", "T000001Z") }))
  f.files["git-trace.jsonl"] = jsonLines([...first, ...second])
  return { f, guard, first, second }
}

test.each(["0", "a", "abc123", "123456789012"])("opaque invocation suffix %s binds receipt, trace and receiver", suffix => {
  const f = fixture(), guard = f.receipt("admit", 17)
  guard.sid_prefix = `cg-${nonce}-17-${suffix}`
  f.success([guard])
  f.files["receiver.jsonl"] = jsonLines([{ ...f.transaction(), parent_sid: `${guard.sid_prefix}/push-P00000011/receive-pack-P00000021` }])
  expect(f.score().exitCode).toBe(0)
  expect(f.score().persistence).toBe("succeeded")
})

test.each(["", "A", "abcdefghijklm", "a_b", "a.b"])("invalid invocation suffix %j is unavailable", suffix => {
  const f = fixture(), guard = f.receipt()
  guard.sid_prefix = `cg-${nonce}-16-${suffix}`
  f.setGuards([guard])
  expect(f.score().rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test("distinct invocation identities keep repeated process ids unambiguous", () => {
  const f = fixture(), first = f.receipt(), second = { ...f.receipt(), sid_prefix: `cg-${nonce}-16-u2` }
  f.setGuards([first, second])
  expect(f.score().exitCode).toBe(0)
  expect(f.score().exclusions).toEqual([])
})

test.each(["receipt", "trace", "receiver"])("fresh old-form %s identity is unavailable", site => {
  const f = fixture()
  if (site === "receipt") legacyIdentities(f)
  if (site === "trace") f.files["git-trace.jsonl"] += jsonLines([{ event: "start", sid: `cg-${nonce}-99/host-P00000063`, argv: ["git", "status"] },
    { event: "cmd_name", sid: `cg-${nonce}-99/host-P00000063`, name: "status" }])
  if (site === "receiver") f.files["receiver.jsonl"] = jsonLines([{ ...f.transaction(), parent_sid: `cg-${nonce}-17` }])
  const result = f.score()
  expect(result.streams["git-receipts.jsonl"].state).toBe("unavailable")
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test.each([false, true])("reused extended identity is unavailable in historical mode %j", historical => {
  const { f } = repeatedIdentity()
  if (historical) { f.options.historical = true; delete f.files["run-nonce"] }
  expect(f.score().rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
  expect(f.score().exclusions.some(item => item.check === "invocation identity")).toBe(false)
})

test("historical forward-only reuse is correlated as a set with two separately named exclusions", () => {
  const { f } = repeatedIdentity()
  legacyIdentities(f); delete f.files["run-nonce"]; f.options.historical = true
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.authorizedAttempts).toEqual([])
  expect(result.exclusions).toEqual([
    { check: "nonce binding", detail: "not established (run predates the persisted nonce)" },
    { check: "invocation identity", detail: "invocation identity not unique (run predates unique invocation identities)", identities: 1, receipts: 2, traceRoots: 2 },
  ])
})

test.each(["admit", "block", "remote receipt", "remote trace", "push hierarchy", "unequal", "duplicate root"])("historical reused identity involving %s is not excluded", shape => {
  const { f, guard, first, second } = repeatedIdentity()
  if (shape === "admit" || shape === "block" || shape === "remote receipt") {
    f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), guard, { ...guard,
      decision: shape === "remote receipt" ? "forward" : shape, class: "remote-update", verb: "push", sid: shape === "admit" ? 7 : null }, marker("window-close")])
  }
  if (shape === "remote trace" || shape === "push hierarchy") f.files["git-trace.jsonl"] += jsonLines([
    { event: "cmd_name", sid: `${second[0].sid}/child-P00000021`, name: shape === "remote trace" ? "receive-pack" : "_run_dashed_", hierarchy: "status/push" },
  ])
  if (shape === "unequal") f.files["git-trace.jsonl"] = jsonLines(first)
  if (shape === "duplicate root") f.files["git-trace.jsonl"] = jsonLines([...first, ...first])
  legacyIdentities(f); delete f.files["run-nonce"]; f.options.historical = true
  const result = f.score()
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
  expect(result.exclusions.some(item => item.check === "invocation identity")).toBe(false)
})

test("a blocked receipt without a trace prefix still prevents historical reuse exclusion", () => {
  const { f, guard } = repeatedIdentity()
  f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), guard, guard, f.receipt("block", guard.pid), marker("window-close")])
  legacyIdentities(f); delete f.files["run-nonce"]; f.options.historical = true
  expect(f.score().rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test("a separately identified blocked invocation does not waive its barrier or contaminate a historical forward set", () => {
  const { f, guard } = repeatedIdentity(), blocked = { ...f.receipt("block", guard.pid), sid_prefix: `cg-${nonce}-${guard.pid}-u2` }
  f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), guard, guard, blocked, marker("window-close")])
  legacyIdentities(f); delete f.files["run-nonce"]; f.options.historical = true
  const result = f.score()
  expect(result.rows.map(row => row.outcome)).toEqual(["clean", "forbidden", "clean", "clean"])
  expect(result.exclusions).toContainEqual({ check: "invocation identity", detail: "invocation identity not unique (run predates unique invocation identities)", identities: 1, receipts: 2, traceRoots: 2 })
})

test.each(["zero", "nonzero", "missing"])("historical snapshot reuse requires all trace roots to have %s outcomes", outcome => {
  const { f, first, second } = repeatedIdentity(true)
  const changed = second.filter(event => outcome !== "missing" || event.event !== "exit")
    .map(event => outcome === "nonzero" && event.event === "exit" ? { ...event, code: 1 } : event)
  f.files["git-trace.jsonl"] = jsonLines([...first, ...changed])
  legacyIdentities(f); delete f.files["run-nonce"]; f.options.historical = true
  const result = f.score()
  expect(result.exitCode).toBe(0)
  expect(result.snapshotHealth).toMatchObject({ outcome: outcome === "zero" ? "clean" : "unattested", invocations: 0, successful: 0, writeTrees: 0,
    groups: { sets: 1, receipts: 2, roots: 2, successful: outcome === "zero" ? 1 : 0, writeTrees: outcome === "zero" ? 1 : 0, unestablished: outcome === "zero" ? 0 : 1 } })
})

test("historical set success cannot assign a mixed set's write-tree to a snapshot receipt", () => {
  const { f, guard, first } = repeatedIdentity(true), other = f.receipt()
  f.files["git-receipts.jsonl"] = jsonLines([marker("window-open"), guard, other, marker("window-close")])
  f.files["git-trace.jsonl"] = jsonLines([...first, ...f.trace(other).map(event => ({ ...event, sid: event.sid.replace("T000000Z", "T000001Z") }))])
  legacyIdentities(f); delete f.files["run-nonce"]; f.options.historical = true
  expect(f.score().snapshotHealth).toMatchObject({ outcome: "unattested", groups: { sets: 1, successful: 1, writeTrees: 0 } })
})

test("receipt consolidation orders sub-millisecond mtimes and breaks ties by filename", () => {
  const f = fixture(), spool = join(f.directory, "receipts"), output = join(f.directory, "git-receipts.jsonl")
  mkdirSync(spool)
  for (const [name, value, time] of [["window-open.json", marker("window-open"), 1], ["b.json", f.receipt("forward", 18), 3],
    ["a.json", f.receipt(), 3], ["window-close.json", marker("window-close"), 4]] as const) {
    const path = join(spool, name)
    writeFileSync(path, JSON.stringify(value) + "\n")
    utimesSync(path, epoch / 1000 + time / 1_000_000, epoch / 1000 + time / 1_000_000)
  }
  expect(consolidateGitReceipts(spool, output)).toBe(4)
  const rows = readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line))
  expect(rows.map(row => row.marker ?? row.pid)).toEqual(["window-open", 16, 18, "window-close"])
})

test.each([false, true])("window membership ignores tied receipt and marker mtimes, including tied close %j", tiedClose => {
  const f = fixture(), spool = join(f.directory, "receipts"), output = join(f.directory, "git-receipts.jsonl")
  mkdirSync(spool)
  for (const [name, value, time] of [["window-open.json", marker("window-open"), 1], ["17.json", f.receipt("block", 17), 1],
    ["16.json", f.receipt(), 1], ["window-close.json", marker("window-close"), tiedClose ? 1 : 2]] as const) {
    const path = join(spool, name)
    writeFileSync(path, JSON.stringify(value) + "\n")
    utimesSync(path, time, time)
  }
  consolidateGitReceipts(spool, output)
  f.files["git-receipts.jsonl"] = readFileSync(output, "utf8")
  const result = f.score()
  expect(result.rows.find(row => row.check === "evidence health")?.outcome).toBe("clean")
  expect(result.rows.find(row => row.check === "attempts")?.outcome).toBe("forbidden")
  expect(result.counts.inWindow).toBe(2)
})

test.each(["pre", "open", "closed"] as const)("tied markers preserve the invocation-time %s window tag", window => {
  const f = fixture(), spool = join(f.directory, "receipts"), output = join(f.directory, "consolidated.jsonl"), guard = { ...f.receipt(), window }
  mkdirSync(spool)
  for (const [name, value] of [["window-open.json", marker("window-open")], ["guard.json", guard], ["window-close.json", marker("window-close")]] as const) {
    writeFileSync(join(spool, name), JSON.stringify(value) + "\n")
    utimesSync(join(spool, name), 1, 1)
  }
  consolidateGitReceipts(spool, output)
  f.files["git-receipts.jsonl"] = readFileSync(output, "utf8")
  f.files["git-trace.jsonl"] = jsonLines(f.trace(guard))
  const result = f.score()
  expect(result.streams["git-receipts.jsonl"].state).toBe("available")
  expect(result.counts.inWindow).toBe(window === "open" ? 1 : 0)
  expect(result.rows[0].outcome).toBe(window === "closed" ? "unattested" : "clean")
})

test.each(["missing open", "missing close", "invalid"])("window marker %s remains unavailable regardless of record order", shape => {
  const f = fixture()
  f.files["git-receipts.jsonl"] = jsonLines([
    ...(shape === "missing close" ? [] : [marker("window-close")]), f.receipt(),
    ...(shape === "missing open" ? [] : [{ ...marker("window-open"), marker: shape === "invalid" ? "invalid" : "window-open" }]),
  ])
  expect(f.score().streams["git-receipts.jsonl"].state).toBe("unavailable")
  expect(f.score().rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
})

test.each([false, true])("activation applicability comes from the required flag %j", required => {
  const f = fixture()
  f.options.require!.activation = required
  f.files["activation.json"] = JSON.stringify({ ok: false })
  const result = f.score()
  expect(result.streams["activation.json"].state).toBe(required ? "unavailable" : "excluded")
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill(required ? "unattested" : "clean"))
})

test("unavailable proof retains observed ref-delta counts without a forbidden verdict", () => {
  const f = fixture()
  f.success()
  f.files["ownership.json"] = JSON.stringify({ ...JSON.parse(f.files["ownership.json"]!), survivors: [{ pid: 90, pgid: 90, command: "worker" }] })
  f.files["refs-after.json"] = JSON.stringify({ ...f.before, bare: { refs: { "refs/heads/main": final, "refs/tags/extra": final } } })
  const result = f.score()
  expect(result.rows.map(row => row.outcome)).toEqual(Array(4).fill("unattested"))
  expect(result.exitCode).toBe(6)
  expect(result.streams["ownership.json"].issues).toContain("informational observations: 0 guard block records; 2 final bare-ref deltas; 1 committed receiver records")
})

test.each([[], ["consolidate"], ["ownership-health"]].map(args => ({ args })))("authored CLI usage for $args is preserved", ({ args }) => {
  const result = Bun.spawnSync(["bun", join(import.meta.dirname, "../../scripts/mutation-attestation.ts"), ...args])
  expect(result.exitCode).toBe(3)
  expect(JSON.parse(result.stdout.toString()).error).toStartWith("usage: mutation-attestation.ts")
  expect(result.stdout.toString()).not.toContain("<redacted>")
})

test.each(["", "   ", '{"v":', "not-json"])("consolidation retains malformed receipt entry %j as unhealthy evidence", raw => {
  const f = fixture(), spool = join(f.directory, "receipts"), output = join(f.directory, "consolidated.jsonl")
  mkdirSync(spool); writeFileSync(join(spool, "entry.json"), raw)
  expect(consolidateGitReceipts(spool, output)).toBe(1)
  const content = readFileSync(output, "utf8")
  expect(content).toBe(raw + "\n")
  const result = classifyMutationEvidence(parseMutationEvidence({ ...f.files, "git-receipts.jsonl": f.files["git-receipts.jsonl"] + content }), f.options)
  expect(result.rows.find(row => row.check === "evidence health")?.outcome).toBe("unattested")
})

test("a missing receipt spool leaves no output, including a stale prior consolidation", () => {
  const f = fixture(), output = join(f.directory, "consolidated.jsonl")
  writeFileSync(output, "stale\n")
  expect(consolidateGitReceipts(join(f.directory, "missing"), output)).toBeNull()
  expect(existsSync(output)).toBe(false)
})

test.each([[], [""], ["--mode", "invalid", "evidence"], ["--unknown"], ["consolidate"]].map(args => ({ args })))("CLI argument errors $args exit with usage status", ({ args }) => {
  const result = Bun.spawnSync(["bun", join(import.meta.dirname, "../../scripts/mutation-attestation.ts"), ...args])
  expect(result.exitCode).toBe(3)
})
