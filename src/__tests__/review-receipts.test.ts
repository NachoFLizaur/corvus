import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  RECEIPT_DIRECTORY_ENV, RECEIPT_DIRECTORY_LEAF, readPublicationReceipts, receiptIdentityKey,
  resolveReceiptDirectory, validPublicationReceipt, writePublicationReceipt,
  type PublicationReceipt, type ReceiptIdentity, type ReceiptOptions, type ReviewReceiptFs,
} from "../review-receipts"

const NOW = "2026-01-02T12:00:00.000Z"
const identity: ReceiptIdentity = { mode: "pr", owner: "example", name: "project", pr: 42, namespace: "reviews/pr42" }
const receipt = (): PublicationReceipt => ({
  schema_version: 1, code_head: "a".repeat(40), round: 1, allocation_id: randomUUID(), attempt_id: randomUUID(),
  generation_id: randomUUID(), manifest_digest: "b".repeat(64), revision: 1, state: "pending", created_at: NOW, updated_at: NOW,
})
function withDirectory(run: (directory: string, opts: ReceiptOptions) => void): void {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-receipts-")))
  try { run(directory, { env: { [RECEIPT_DIRECTORY_ENV]: join(directory, "receipts") } }) }
  finally { fs.rmSync(directory, { recursive: true, force: true }) }
}

describe("publication receipts", () => {
  test.each(["EACCES", "EIO", "EMFILE", "EISDIR"])("receipt I/O failures disclose their operation and %s", code => withDirectory((_directory, opts) => {
    const pending = receipt()
    expect(writePublicationReceipt(identity, pending, opts).ok).toBe(true)
    for (const method of ["realpathSync", "lstatSync", "statSync", "readdirSync", "readFileSync"]) {
      const io: ReviewReceiptFs = new Proxy({ ...fs }, { get(target, key) {
        return key === method ? () => { throw Object.assign(new Error("denied"), { code }) } : Reflect.get(target, key)
      } })
      expect(readPublicationReceipts(identity, { ...opts, fs: io })).toMatchObject({ ok: false, reason: "receipt-read-error", code })
    }
    const io: ReviewReceiptFs = { ...fs, writeFileSync() { throw Object.assign(new Error("denied"), { code }) } }
    expect(writePublicationReceipt(identity, { ...pending, state: "published" }, { ...opts, fs: io }))
      .toMatchObject({ ok: false, reason: "receipt-write-error", code, installed: false })
    const unreadable: ReviewReceiptFs = { ...fs, readFileSync() { throw Object.assign(new Error("denied"), { code }) } }
    expect(writePublicationReceipt(identity, { ...pending, state: "published" }, { ...opts, fs: unreadable }))
      .toMatchObject({ ok: false, reason: "receipt-read-error", code, installed: false })
  }))

  test("uses the XDG convention and a single host override on every platform", () => withDirectory((directory, opts) => {
    expect(resolveReceiptDirectory({ env: {}, homeDirectory: directory })).toEqual({ ok: true, receiptDirectory: join(directory, ".local/state", RECEIPT_DIRECTORY_LEAF) })
    expect(resolveReceiptDirectory({ env: { XDG_STATE_HOME: join(directory, "state") } })).toEqual({ ok: true, receiptDirectory: join(directory, "state", RECEIPT_DIRECTORY_LEAF) })
    expect(resolveReceiptDirectory(opts)).toEqual({ ok: true, receiptDirectory: join(directory, "receipts") })
    expect(resolveReceiptDirectory({ env: { [RECEIPT_DIRECTORY_ENV]: "relative" } })).toMatchObject({ ok: false, reason: "receipt-store-unavailable" })
    expect(resolveReceiptDirectory({ env: { XDG_STATE_HOME: "relative" } })).toMatchObject({ ok: false, reason: "receipt-store-unavailable" })
  }))

  test.each(["directory", "file"])("rejects a receipt directory inside an ancestor with a .git %s", kind => withDirectory((directory) => {
    const repository = join(directory, "repository")
    fs.mkdirSync(repository)
    if (kind === "directory") fs.mkdirSync(join(repository, ".git"))
    else fs.writeFileSync(join(repository, ".git"), "gitdir: metadata\n")
    const opts = { env: { [RECEIPT_DIRECTORY_ENV]: join(repository, "state/receipts") } }
    expect(writePublicationReceipt(identity, receipt(), opts)).toMatchObject({ ok: false, reason: "receipt-directory-in-working-tree" })
    expect(fs.existsSync(join(repository, "state"))).toBe(false)
    fs.symlinkSync(repository, join(directory, "alias"))
    expect(resolveReceiptDirectory({ env: { [RECEIPT_DIRECTORY_ENV]: join(directory, "alias/state") } }))
      .toMatchObject({ ok: false, reason: "receipt-directory-in-working-tree", receiptDirectory: join(repository, "state") })
    const outside = join(directory, "outside")
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, join(repository, "external"))
    expect(resolveReceiptDirectory({ env: { [RECEIPT_DIRECTORY_ENV]: join(repository, "external/receipts") } }))
      .toMatchObject({ ok: false, reason: "receipt-directory-in-working-tree" })
  }))

  test("keys PR receipts without checkout paths and LOCAL receipts by canonical state directory", () => withDirectory((directory, opts) => {
    expect(receiptIdentityKey(identity, opts)).toBe(receiptIdentityKey({ ...identity, owner: "EXAMPLE", name: "PROJECT" }, opts))
    expect(receiptIdentityKey({ ...identity, namespace: "tasks/other/reviews/pr42" }, opts)).not.toBe(receiptIdentityKey(identity, opts))
    const state = join(directory, "state")
    fs.mkdirSync(state)
    fs.symlinkSync(state, join(directory, "state-alias"))
    const local = { mode: "local", stateDirectory: state, namespace: "reviews/local-main" } as const
    expect(receiptIdentityKey(local, opts)).toBe(receiptIdentityKey({ ...local, stateDirectory: join(directory, "state-alias") }, opts))
    expect(receiptIdentityKey({ ...local, stateDirectory: join(directory, "elsewhere") }, opts)).not.toBe(receiptIdentityKey(local, opts))
    expect(receiptIdentityKey({ ...identity, namespace: "reviews/../pr42" }, opts)).toBeNull()
  }))

  test("writes private atomic receipts containing identifiers rather than repository paths or review text", () => withDirectory((directory, opts) => {
    const pending = receipt()
    const written = writePublicationReceipt(identity, pending, opts)
    expect(written).toEqual({ ok: true, receiptDirectory: join(directory, "receipts"), durability: "flushed" })
    const keyDirectory = join(directory, "receipts", receiptIdentityKey(identity, opts)!)
    const path = join(keyDirectory, fs.readdirSync(keyDirectory)[0])
    expect(fs.statSync(keyDirectory).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path).mode & 0o777).toBe(0o600)
    const bytes = fs.readFileSync(path, "utf8")
    expect(bytes).not.toContain(directory)
    expect(bytes).not.toContain(identity.owner)
    expect(JSON.parse(bytes)).toEqual(pending)
    expect(writePublicationReceipt(identity, { ...pending, state: "published" }, opts).ok).toBe(true)
    expect(readPublicationReceipts(identity, opts)).toMatchObject({ ok: true, receipts: [{ ...pending, state: "published" }] })
    expect(writePublicationReceipt(identity, pending, opts)).toMatchObject({ ok: false, reason: "receipt-store-unavailable" })
    expect(writePublicationReceipt(identity, { ...pending, state: "published", round: 2 }, opts)).toMatchObject({ ok: false, reason: "receipt-store-unavailable" })
  }))

  test("rejects unknown schemas, extra fields and abandoned fresh allocations", () => withDirectory((directory, opts) => {
    const pending = receipt()
    for (const invalid of [{ ...pending, schema_version: 2 }, { ...pending, body: "review text" }, { ...pending, state: "abandoned" }]) {
      expect(validPublicationReceipt(invalid)).toBe(false)
      expect(writePublicationReceipt(identity, invalid as PublicationReceipt, opts)).toMatchObject({ ok: false, reason: "invalid-receipt" })
    }
    expect(writePublicationReceipt(identity, pending, opts).ok).toBe(true)
    const keyDirectory = join(directory, "receipts", receiptIdentityKey(identity, opts)!)
    const path = join(keyDirectory, fs.readdirSync(keyDirectory)[0])
    fs.writeFileSync(path, JSON.stringify({ ...pending, schema_version: 2 }))
    expect(readPublicationReceipts(identity, opts)).toMatchObject({ ok: false, reason: "receipt-store-unavailable" })
  }))

  test.each([false, true])("a receipt rename failure after side effect=%s reports visibility without rollback", after => withDirectory((directory, opts) => {
    const pending = receipt()
    const io: ReviewReceiptFs = { ...fs, renameSync(from, to) {
      if (after) fs.renameSync(from, to)
      throw Object.assign(new Error("interrupted"), { code: "EIO" })
    } }
    expect(writePublicationReceipt(identity, pending, { ...opts, fs: io })).toMatchObject({ ok: false, installed: after })
    expect(readPublicationReceipts(identity, opts)).toMatchObject({ ok: true, receipts: after ? [pending] : [] })
    const keyDirectory = resolve(directory, "receipts", receiptIdentityKey(identity, opts)!)
    expect(fs.readdirSync(keyDirectory).some(name => name.endsWith(".tmp"))).toBe(false)
  }))
})
