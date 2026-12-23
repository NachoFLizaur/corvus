import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { acquire } from "../review-lock"
import { RECEIPT_DIRECTORY_ENV, receiptIdentityKey } from "../review-receipts"
import { inspectGenerations, publishGeneration, readCurrentGeneration, readDeliveryRecord, writeDeliveryRecord, inspectRecord, RECORD_LIMITS, readPublishedAncestor,
  recoverGenerations, type CurrentGeneration, type GenerationMembers, type GenerationOptions, type GenerationPublication, type PublishGenerationInput,
  type ReviewGenerationFs } from "../review-generation-store"
import { GENERATION_MANIFEST_FILE, GENERATION_MEMBER_NAMES, GENERATION_POINTER_FILE, ROUND_DELIVERY_FILE, generationDirectoryName, roundEntryName, parseRoundEntryName } from "../review-storage-class"

const NOW = "2026-01-02T12:00:00.000Z"
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const members = (label = "first"): GenerationMembers => ({
  "candidate.json": Buffer.from(`candidate:${label}`), "controls.json": Buffer.from(`controls:${label}`),
  "unit-plan.json": Buffer.from(`plan:${label}`), "evidence.json": Buffer.from(`evidence:${label}`), "verdict.json": Buffer.from(`verdict:${label}`),
})
type Fixture = ReturnType<typeof fixture>
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-generations-")))
  const reviewStateRoot = join(directory, "repository/.corvus")
  fs.mkdirSync(reviewStateRoot, { recursive: true })
  fs.mkdirSync(join(directory, "repository/.git"))
  const input: PublishGenerationInput = {
    reviewRoot: "reviews/pr42", identity: { mode: "pr", owner: "example", name: "project", pr: 42, namespace: "reviews/pr42" },
    codeHead: "a".repeat(40), runId: "review-run", round: 1, revision: 1, attemptId: randomUUID(),
    evidenceIdentityDigest: "d".repeat(64), authenticatedAuthor: "reviewer", createdAt: NOW, members: members(), intent: { kind: "fresh" },
  }
  const opts: GenerationOptions = { reviewStateRoot, now: () => new Date(NOW), receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(directory, "receipts") } } }
  expect(acquire({ reviewRoot: input.reviewRoot, runId: input.runId }, opts).ok).toBe(true)
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true })
  return { directory, input, opts, cleanup }
}
function withFixture(run: (value: Fixture) => void): void {
  const value = fixture()
  try { run(value) } finally { value.cleanup() }
}
function published(input: PublishGenerationInput, opts: GenerationOptions): GenerationPublication {
  const result = publishGeneration(input, opts)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.reason)
  return result
}
function current(input: PublishGenerationInput, saved: GenerationPublication, opts: GenerationOptions): CurrentGeneration {
  const result = readCurrentGeneration({ ...input, allocationId: saved.allocationId }, opts)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.reason)
  return result
}
function revision(input: PublishGenerationInput, saved: GenerationPublication, label = "second"): PublishGenerationInput {
  return { ...input, revision: saved.revision + 1, members: members(label), intent: { kind: "revision", allocationId: saved.allocationId, baseGenerationId: saved.generationId } }
}
function entry(input: PublishGenerationInput, saved: GenerationPublication, opts: GenerationOptions): string {
  return join(opts.reviewStateRoot, input.reviewRoot, input.codeHead, roundEntryName(saved.round, saved.allocationId))
}
const boundaries = new Set(["mkdirSync", "writeFileSync", "openSync", "fsyncSync", "closeSync", "renameSync"])
function instrument(events: string[], failAt = -1, after = false): ReviewGenerationFs {
  let index = 0
  return new Proxy({ ...fs }, {
    get(target, key) {
      const original = Reflect.get(target, key)
      if (typeof original !== "function" || !boundaries.has(String(key))) return original
      return (...args: unknown[]) => {
        const fail = index++ === failAt
        events.push(String(key))
        if (fail && !after) throw Object.assign(new Error("interrupted"), { code: "EIO" })
        const result = original(...args)
        if (fail) throw Object.assign(new Error("interrupted"), { code: "EIO" })
        return result
      }
    },
  })
}

describe("round delivery records", () => {
  test.each(["EACCES", "EIO", "EMFILE", "EISDIR"])("delivery reads disclose %s and never claim absence", code => withFixture(({ input, opts }) => {
    const saved = published(input, opts), selected = { ...input, allocationId: saved.allocationId, generationId: saved.generationId }
    const written = writeDeliveryRecord({ ...selected, delivery: delivery() }, opts)
    expect(written).toMatchObject({ ok: true, exists: true })
    const io: ReviewGenerationFs = { ...fs, readFileSync(path) {
      if (path.endsWith(ROUND_DELIVERY_FILE)) throw Object.assign(new Error("denied"), { code })
      return fs.readFileSync(path)
    } }
    expect(readDeliveryRecord(selected, { ...opts, fs: io })).toMatchObject({ ok: false, reason: "delivery-read-error", code })
    expect(writeDeliveryRecord({ ...selected, delivery: delivery() }, { ...opts, fs: io })).toMatchObject({ ok: false, reason: "delivery-read-error", code })
    expect(readDeliveryRecord(selected, opts)).toEqual(written)
  }))

  test("record identities stop reading at the cumulative byte limit", () => withFixture(({ directory }) => {
    const root = join(directory, "legacy"), file = join(root, "record"), block = Buffer.alloc(RECORD_LIMITS.fileBytes)
    fs.mkdirSync(root); fs.writeFileSync(file, "xx")
    let reads = 0
    const virtual = (count: number): ReviewGenerationFs => ({ ...fs,
      readdirSync: () => Array.from({ length: count }, (_, index) => String(index)),
      lstatSync: path => fs.lstatSync(path === root ? root : file),
      statSync: path => path === root ? fs.statSync(root) : Object.assign(fs.statSync(file), { size: RECORD_LIMITS.fileBytes }),
      readFileSync: () => { reads++; return block },
    })
    expect(inspectRecord(root, virtual(4))).not.toHaveProperty("reason")
    reads = 0
    expect(inspectRecord(root, virtual(5))).toHaveProperty("reason", "record-over-limit")
    expect(reads).toBe(4)
  }))
  const delivery = () => ({ status: "synthesized", reason: null, recoverable: true, posted: false, review_url: null,
    posted_at: null, artifact_sha256: "f".repeat(64), history: { source: "fetched", authenticated_author: "reviewer" } })
  function query(input: PublishGenerationInput, saved: GenerationPublication) {
    return { ...input, allocationId: saved.allocationId, generationId: saved.generationId }
  }

  test("delivery writes flush and recheck ownership without changing immutable members or manifest bytes", () => withFixture(({ input, opts }) => {
    const saved = published(input, opts), selected = query(input, saved), before = current(input, saved, opts)
    expect(readDeliveryRecord(selected, opts)).toEqual({ ok: true, exists: false })
    const events: string[] = []
    const result = writeDeliveryRecord({ ...selected, delivery: delivery() }, { ...opts, fs: instrument(events) })
    expect(result).toMatchObject({ ok: true, exists: true, delivery: { ...delivery(), code_head: input.codeHead, round: input.round,
      generation_id: saved.generationId, manifest_digest: saved.manifestDigest, allocation_id: saved.allocationId, updated_at: NOW } })
    expect(events.filter(event => event === "fsyncSync").length).toBeGreaterThanOrEqual(2)
    expect(events).toContain("renameSync")
    expect(readDeliveryRecord(selected, opts)).toEqual(result)
    expect(current(input, saved, opts)).toEqual(before)
    expect(fs.readdirSync(entry(input, saved, opts)).sort()).toEqual([GENERATION_POINTER_FILE, ROUND_DELIVERY_FILE, generationDirectoryName(saved.generationId)].sort())
  }))

  test("each write/flush/rename boundary preserves the previous delivery record before and after side effects", () => {
    const events: string[] = []
    withFixture(({ input, opts }) => {
      const saved = published(input, opts), selected = query(input, saved)
      expect(writeDeliveryRecord({ ...selected, delivery: delivery() }, opts).ok).toBe(true)
      expect(writeDeliveryRecord({ ...selected, delivery: { ...delivery(), reason: "Updated" } }, { ...opts, fs: instrument(events) }).ok).toBe(true)
    })
    for (let index = 0; index < events.length; index++) for (const after of [false, true]) withFixture(({ input, opts }) => {
      const saved = published(input, opts), selected = query(input, saved), path = join(entry(input, saved, opts), ROUND_DELIVERY_FILE)
      const previous = writeDeliveryRecord({ ...selected, delivery: delivery() }, opts)
      expect(previous.ok).toBe(true)
      const bytes = fs.readFileSync(path)
      const result = writeDeliveryRecord({ ...selected, delivery: { ...delivery(), reason: "Updated" } }, { ...opts, fs: instrument([], index, after) })
      expect(result.ok).toBe(false)
      expect(fs.readFileSync(path)).toEqual(bytes)
      expect(readDeliveryRecord(selected, opts)).toEqual(previous)
      expect(fs.readdirSync(entry(input, saved, opts)).some(name => name.endsWith(".tmp") || name.endsWith(".previous"))).toBe(false)
    })
  }, 120_000)

  test("lost ownership or a superseding generation during a write refuses before visibility", () => withFixture(({ input, opts }) => {
    const saved = published(input, opts), selected = query(input, saved), path = join(entry(input, saved, opts), ROUND_DELIVERY_FILE)
    expect(writeDeliveryRecord({ ...selected, delivery: delivery() }, opts).ok).toBe(true)
    const previous = fs.readFileSync(path)
    expect(writeDeliveryRecord({ ...selected, runId: "other", delivery: delivery() }, opts)).toMatchObject({ ok: false, reason: "not-lock-owner" })
    expect(writeDeliveryRecord({ ...selected, delivery: delivery() }, { ...opts, now: () => new Date("2026-01-02T14:00:00.000Z") }))
      .toMatchObject({ ok: false, reason: "not-lock-owner" })
    const io: ReviewGenerationFs = { ...fs, writeFileSync(path, bytes, flags) {
      fs.writeFileSync(path, bytes, flags)
      if (path.endsWith(".tmp") && path.includes(ROUND_DELIVERY_FILE)) {
        expect(acquire({ reviewRoot: input.reviewRoot, runId: "other", force: true }, opts).ok).toBe(true)
      }
    } }
    expect(writeDeliveryRecord({ ...selected, delivery: delivery() }, { ...opts, fs: io })).toMatchObject({ ok: false, reason: "not-lock-owner" })
    expect(fs.readFileSync(path)).toEqual(previous)
    expect(acquire({ reviewRoot: input.reviewRoot, runId: input.runId, force: true }, opts).ok).toBe(true)
    let replaced = false
    const revisionFs: ReviewGenerationFs = { ...fs, writeFileSync(path, bytes, flags) {
      fs.writeFileSync(path, bytes, flags)
      if (!replaced && path.endsWith(".tmp") && path.includes(ROUND_DELIVERY_FILE)) { replaced = true; published(revision(input, saved), opts) }
    } }
    expect(writeDeliveryRecord({ ...selected, delivery: delivery() }, { ...opts, fs: revisionFs })).toMatchObject({ ok: false, reason: "stale-generation" })
    expect(fs.readFileSync(path)).toEqual(previous)
    expect(readDeliveryRecord(selected, opts)).toMatchObject({ ok: false, reason: "stale-generation" })
  }))

  test.each(["temporary", "final"])("failed %s readback restores prior delivery bytes", stage => withFixture(({ input, opts }) => {
    const saved = published(input, opts), selected = query(input, saved), path = join(entry(input, saved, opts), ROUND_DELIVERY_FILE)
    const previous = writeDeliveryRecord({ ...selected, delivery: delivery() }, opts)
    const before = fs.readFileSync(path)
    let renamed = false
    const io: ReviewGenerationFs = { ...fs,
      renameSync(from, to) { fs.renameSync(from, to); if (to === path) renamed = true },
      readFileSync(target) {
        const bytes = fs.readFileSync(target)
        if (stage === "temporary" && target.includes(ROUND_DELIVERY_FILE) && target.endsWith(".tmp") || stage === "final" && renamed && target === path) {
          throw new Error("Interrupted readback")
        }
        return bytes
      },
    }
    expect(writeDeliveryRecord({ ...selected, delivery: { ...delivery(), reason: "Changed" } }, { ...opts, fs: io }).ok).toBe(false)
    expect(fs.readFileSync(path)).toEqual(before)
    expect(readDeliveryRecord(selected, opts)).toEqual(previous)
    expect(fs.readdirSync(entry(input, saved, opts)).some(name => name.endsWith(".tmp") || name.endsWith(".previous"))).toBe(false)
  }))

  test("a revision reports the older delivery record as superseded", () => withFixture(({ input, opts }) => {
    const saved = published(input, opts)
    const written = writeDeliveryRecord({ ...query(input, saved), delivery: delivery() }, opts)
    if (!written.ok || !written.exists) throw new Error("Expected record")
    const revised = published(revision(input, saved), opts)
    expect(readDeliveryRecord(query(input, revised), opts)).toEqual({ ok: true, exists: false, superseded_delivery: written.delivery })
  }))
  test("LOCAL records can retain local-only outcomes but cannot claim posting", () => withFixture(({ input, opts }) => {
    const local: PublishGenerationInput = { ...input, reviewRoot: "reviews/local-main", authenticatedAuthor: null,
      identity: { mode: "local", namespace: "reviews/local-main", stateDirectory: opts.reviewStateRoot } }
    expect(acquire({ reviewRoot: local.reviewRoot, runId: local.runId }, opts).ok).toBe(true)
    const saved = published(local, opts), selected = query(local, saved)
    const fields = { ...delivery(), status: "local-only-final", recoverable: false, reason: "Saved locally", history: { source: "local", authenticated_author: null } }
    expect(writeDeliveryRecord({ ...selected, delivery: fields }, opts).ok).toBe(true)
    expect(writeDeliveryRecord({ ...selected, delivery: { ...fields, status: "posted", posted: true,
      review_url: "https://github.com/example/project/pull/42#pullrequestreview-1", posted_at: NOW } }, opts))
      .toMatchObject({ ok: false, reason: "invalid-delivery" })
  }))
})

describe("saved generation publication", () => {
  test("seals exact opaque member bytes with one canonical manifest digest and immutable ancestry", () => withFixture(({ input, opts }) => {
    const first = published(input, opts)
    const firstEntry = entry(input, first, opts)
    const manifestPath = join(firstEntry, generationDirectoryName(first.generationId), GENERATION_MANIFEST_FILE)
    const bytes = fs.readFileSync(manifestPath)
    expect(sha256(bytes)).toBe(first.manifestDigest)
    expect(first.receiptDirectory).toBe(opts.receipts!.env![RECEIPT_DIRECTORY_ENV]!)
    expect(current(input, first, opts).members).toEqual(input.members)
    expect(current(input, first, opts).receipt.manifest_digest).toBe(first.manifestDigest)
    const second = published(revision(input, first), opts)
    const third = published(revision(input, second, "third"), opts)
    const selected = current(input, third, opts)
    expect(selected.manifest.ancestry).toEqual([
      { generation_id: first.generationId, manifest_digest: first.manifestDigest },
      { generation_id: second.generationId, manifest_digest: second.manifestDigest },
    ])
    expect(selected.manifest.base_generation).toEqual(selected.manifest.ancestry[1])
    expect(fs.readFileSync(manifestPath)).toEqual(bytes)
    expect(Object.keys(selected.manifest)).not.toEqual(expect.arrayContaining(["posted", "posted_at", "artifact_digest", "url"]))
    expect(readCurrentGeneration({ ...input, allocationId: first.allocationId, generationId: first.generationId }, opts)).toMatchObject({ ok: false, reason: "stale-generation" })
    expect(publishGeneration(revision(input, first), opts)).toMatchObject({ ok: false, reason: "stale-generation" })
  }))

  test("flushes members and directories before visibility and brackets visibility with receipt writes", () => withFixture(({ input, opts }) => {
    const events: string[] = []
    const descriptors = new Map<number, string>()
    const io: ReviewGenerationFs = { ...fs,
      openSync(path, flags, mode) { const fd = fs.openSync(path, flags, mode); descriptors.set(fd, path); return fd },
      fsyncSync(fd) { events.push("flush:" + descriptors.get(fd)); fs.fsyncSync(fd) },
      closeSync(fd) { fs.closeSync(fd); descriptors.delete(fd) },
      renameSync(from, to) {
        if (to.includes("receipts") && to.endsWith(".json")) events.push("receipt:" + JSON.parse(fs.readFileSync(from, "utf8")).state)
        if (parseRoundEntryName(to.split("/").at(-1)!)) events.push("visible")
        fs.renameSync(from, to)
      },
    }
    const saved = published(input, { ...opts, fs: io })
    const visible = events.indexOf("visible")
    const pending = events.indexOf("receipt:pending")
    const finalEntry = entry(input, saved, opts)
    expect(pending).toBeGreaterThan(0)
    expect(visible).toBeGreaterThan(pending)
    expect(events.indexOf("receipt:published")).toBeGreaterThan(visible)
    for (const name of [...Object.keys(input.members), GENERATION_MANIFEST_FILE]) {
      expect(events.slice(0, pending).some(event => event.endsWith("/" + name))).toBe(true)
    }
    expect(events.slice(0, pending).some(event => event.endsWith(generationDirectoryName(saved.generationId)))).toBe(true)
    expect(events.slice(visible + 1, events.indexOf("receipt:published"))).toContain("flush:" + dirname(finalEntry))
  }))

  test.each(["older", "unreceipted", "missing", "malformed"])("receipts select the newest revision when the pointer is %s", kind => withFixture(({ input, opts }) => {
    const first = published(input, opts)
    const pointer = join(entry(input, first, opts), GENERATION_POINTER_FILE)
    const old = fs.readFileSync(pointer)
    const second = published(revision(input, first), opts)
    if (kind === "older") fs.writeFileSync(pointer, old)
    if (kind === "missing") fs.unlinkSync(pointer)
    if (kind === "malformed") fs.writeFileSync(pointer, "{broken")
    if (kind === "unreceipted") fs.writeFileSync(pointer, JSON.stringify({ schema_version: 1, generation_id: randomUUID(), manifest_digest: "f".repeat(64) }) + "\n")
    expect(current(input, second, opts)).toMatchObject({ generationId: second.generationId, diagnostics: ["pointer-disagreement"], members: members("second") })
  }))

  test.each([["older", "same"], ["older", "different"], ["newer", "same"], ["newer", "different"]])("reads a superseded revision of the %s round beside another round at the %s head", (revised, head) => withFixture(({ input, opts }) => {
    const later = { ...input, round: 2, attemptId: randomUUID(), members: members("round-two"), ...(head === "different" ? { codeHead: "b".repeat(40) } : {}) }
    const rounds = [{ input, saved: published(input, opts) }, { input: later, saved: published(later, opts) }]
    const target = rounds[revised === "older" ? 0 : 1], latest = published(revision(target.input, target.saved), opts)
    const read = (generationId: string) => readPublishedAncestor({ ...target.input, generationId }, opts)
    expect(read(target.saved.generationId)).toMatchObject({ ok: true, round: target.input.round, generationId: target.saved.generationId,
      manifestDigest: target.saved.manifestDigest, manifest: { revision: 1, code_head: target.input.codeHead }, members: target.input.members })
    expect(read(latest.generationId)).toMatchObject({ ok: true, generationId: latest.generationId, members: members("second") })
  }))

  test.each([["missing", "missing-or-corrupt"], ["wrong digest", "missing-or-corrupt"]])("a superseded revision with a %s receipt is never trusted", (kind, reason) => withFixture(({ input, opts }) => {
    const first = published(input, opts), second = published(revision(input, first), opts)
    const directory = join(opts.receipts!.env![RECEIPT_DIRECTORY_ENV]!, receiptIdentityKey(input.identity, opts.receipts)!)
    const file = join(directory, fs.readdirSync(directory).find(name => name.includes(first.generationId))!)
    if (kind === "missing") fs.unlinkSync(file)
    else fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), manifest_digest: "0".repeat(64) }) + "\n")
    expect(second.ok).toBe(true)
    expect(readPublishedAncestor({ ...input, generationId: first.generationId }, opts)).toMatchObject({ ok: false, reason })
  }))
  test.each(["fresh", "revision"] as const)("every %s publication boundary preserves coherent state before and after side effects", kind => {
    const events: string[] = []
    withFixture(({ input, opts }) => {
      const next = kind === "revision" ? revision(input, published(input, opts)) : input
      published(next, { ...opts, fs: instrument(events) })
    })
    expect(events).toContain("writeFileSync")
    expect(events).toContain("fsyncSync")
    expect(events).toContain("renameSync")
    for (let index = 0; index < events.length; index++) for (const after of [false, true]) withFixture(({ input, opts }) => {
      const first = kind === "revision" ? published(input, opts) : undefined
      const next = first ? revision(input, first) : input
      const calls: string[] = []
      const result = publishGeneration(next, { ...opts, fs: instrument(calls, index, after) })
      expect(calls.length).toBeGreaterThanOrEqual(index + 1)
      const recovered = recoverGenerations(input, opts)
      expect(recovered.ok).toBe(true)
      if (!recovered.ok) return
      if (first) {
        const selected = current(input, first, opts)
        expect(["candidate:first", "candidate:second"]).toContain(Buffer.from(selected.members[GENERATION_MEMBER_NAMES.candidate]).toString())
        const label = Buffer.from(selected.members[GENERATION_MEMBER_NAMES.candidate]).toString().split(":")[1]
        expect(selected.members).toEqual(members(label))
      } else if (!recovered.receipts.length) {
        expect(recovered.observedRoundNumbers).toEqual([])
        expect(result).toMatchObject({ ok: false, numberConsumed: false })
      } else {
        expect(recovered.observedRoundNumbers).toEqual([1])
        const selected = recovered.allocations[0]
        if (selected.ok) expect(selected.members).toEqual(input.members)
        else expect(selected).toMatchObject({ state: "gap", round: 1, reason: "publication-outcome-unknown" })
      }
      if (result.ok && result.durability === "indeterminate") expect(recovered.allocations[0].ok).toBe(true)
    })
  }, 120_000)

  test.each([false, true])("settles an interrupted revision visible=%s exactly once", visible => withFixture(({ input, opts }) => {
    const first = published(input, opts)
    const io: ReviewGenerationFs = { ...fs, renameSync(from, to) {
      if (to.endsWith("/" + GENERATION_POINTER_FILE)) {
        if (visible) fs.renameSync(from, to)
        throw new Error("interrupted")
      }
      fs.renameSync(from, to)
    } }
    const result = publishGeneration(revision(input, first), { ...opts, fs: io })
    expect(result.ok).toBe(visible)
    const recovered = recoverGenerations(input, opts)
    expect(recovered).toMatchObject({ ok: true, receipts: expect.arrayContaining([expect.objectContaining({ revision: 2, state: visible ? "published" : "abandoned" })]) })
    expect(current(input, first, opts).members).toEqual(members(visible ? "second" : "first"))
    expect(recoverGenerations(input, opts)).toEqual(recovered)
  }))

  test("unavailable receipts make local entries unattributable without changing the previous save", () => withFixture(({ input, opts }) => {
    const first = published(input, opts)
    const unavailable = { ...opts, receipts: { ...opts.receipts, fs: { ...fs, readdirSync() { throw new Error("unavailable") } } } }
    expect(inspectGenerations(input, unavailable)).toMatchObject({ ok: true, receiptStatus: "unavailable", allocations: [], recordLocations: [expect.objectContaining({ round: 1 })] })
    expect(publishGeneration(revision(input, first), unavailable)).toMatchObject({ ok: false, reason: "receipt-read-error" })
    expect(current(input, first, opts).members).toEqual(input.members)
  }))

  test("checks fresh ownership both at entry and immediately before visibility", () => withFixture(({ input, opts }) => {
    expect(publishGeneration({ ...input, runId: "other" }, opts)).toMatchObject({ ok: false, reason: "not-lock-owner", numberConsumed: false })
    expect(publishGeneration(input, { ...opts, now: () => new Date("2026-01-02T14:00:00.000Z") })).toMatchObject({ ok: false, reason: "not-lock-owner" })
    const io: ReviewGenerationFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to)
      if (to.endsWith(".json") && to.includes("receipts")) {
        expect(acquire({ reviewRoot: input.reviewRoot, runId: "other", force: true }, opts).ok).toBe(true)
      }
    } }
    expect(publishGeneration(input, { ...opts, fs: io })).toMatchObject({ ok: false, reason: "not-lock-owner", numberConsumed: true })
    expect(inspectGenerations(input, opts)).toMatchObject({ ok: true, allocations: [{ state: "gap", reason: "publication-outcome-unknown" }] })
  }))

  test("relative and absolute namespace spellings agree while escaping symlinks and generation leaves reject", () => withFixture(({ directory, input, opts }) => {
    const saved = published(input, opts)
    const absolute = join(opts.reviewStateRoot, input.reviewRoot)
    expect(current({ ...input, reviewRoot: absolute }, saved, opts).manifestDigest).toBe(saved.manifestDigest)
    fs.symlinkSync(absolute, join(opts.reviewStateRoot, "reviews/alias"))
    expect(readCurrentGeneration({ ...input, reviewRoot: "reviews/alias", allocationId: saved.allocationId }, opts)).toMatchObject({ ok: false })
    fs.symlinkSync(directory, join(absolute, "outside"))
    expect(readCurrentGeneration({ ...input, reviewRoot: "reviews/pr42/outside", allocationId: saved.allocationId }, opts)).toMatchObject({ ok: false })
    const candidate = join(entry(input, saved, opts), generationDirectoryName(saved.generationId), GENERATION_MEMBER_NAMES.candidate)
    fs.unlinkSync(candidate)
    fs.symlinkSync(join(absolute, "lock.yaml"), candidate)
    expect(readCurrentGeneration({ ...input, allocationId: saved.allocationId }, opts)).toMatchObject({ ok: false, reason: "missing-or-corrupt" })
  }))

  test("a reader keeps one generation when a publisher replaces the pointer during member reads", () => withFixture(({ input, opts }) => {
    const first = published(input, opts)
    let replaced = false, pointerReads = 0
    const io: ReviewGenerationFs = { ...fs, readFileSync(path) {
      if (path.endsWith("/" + GENERATION_POINTER_FILE)) pointerReads++
      if (!replaced && path.endsWith("/" + GENERATION_MEMBER_NAMES.candidate)) {
        replaced = true
        published(revision(input, first), opts)
      }
      return fs.readFileSync(path)
    } }
    const selected = current(input, first, { ...opts, fs: io })
    expect(pointerReads).toBe(1)
    expect(selected.members).toEqual(members("first"))
    expect(current(input, first, opts).members).toEqual(members("second"))
  }))
})
