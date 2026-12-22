import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { publishGeneration } from "../../review-generation-store"
import { acquire, release } from "../../review-lock"
import type { ReceiptOptions } from "../../review-receipts"
import { generationDirectoryName, roundEntryName } from "../../review-storage-class"
import type { SyncOptions } from "../../review-sync"

export const SYNC_URL = "https://github.com/example/project.git", SYNC_REF = "refs/corvus/pr42", SYNC_ROOT = ".corvus/reviews/pr42"
const REAL_GIT = Bun.which("git")!

/** Serves the one known address from a local bare repository; any other address throws, so no test reaches the network. */
export function localGitHub(remote: string, beforePush: () => unknown = () => {}) {
  const calls: string[] = []
  const options: SyncOptions = { wait: async () => { calls.push("wait") }, gitExec: async (argv, { cwd, env, input, timeoutMs, maxBytes }) => {
    const verb = argv.find(arg => ["fetch", "push", "ls-remote", "clone"].includes(arg)), addresses = argv.filter(arg => /^[a-z+]+:\/\//.test(arg))
    if (addresses.length !== Number(Boolean(verb)) || addresses.some(address => address !== SYNC_URL)) throw new Error("Unknown Git address")
    if (verb) calls.push(verb)
    if (verb === "push") await beforePush()
    const forwarded = argv.flatMap(arg => arg === SYNC_URL ? [remote] : arg === verb ? ["-c", "protocol.file.allow=always", arg] : [arg])
    const result = spawnSync(REAL_GIT, forwarded, { cwd, env, input, timeout: timeoutMs, maxBuffer: maxBytes })
    return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString().replaceAll(remote, SYNC_URL) }
  } }
  return { calls, options }
}

/** Seals a round of example/project#42 with this machine's receipts and returns its generation path below the review root. */
export function sealRound(workspace: string, receipts: ReceiptOptions, round = 1): string {
  const opts = { reviewStateRoot: join(workspace, ".corvus"), receipts }, reviewRoot = "reviews/pr42", runId = "sync-test", codeHead = "a".repeat(40)
  mkdirSync(opts.reviewStateRoot, { recursive: true })
  acquire({ reviewRoot, runId }, opts)
  const member = () => Buffer.from(`{"id":"${randomUUID()}"}\n`)
  const saved = publishGeneration({ reviewRoot, identity: { mode: "pr", owner: "example", name: "project", pr: 42, namespace: reviewRoot }, codeHead, runId,
    round, revision: 1, attemptId: randomUUID(), evidenceIdentityDigest: "e".repeat(64), authenticatedAuthor: "reviewer", createdAt: new Date().toISOString(),
    intent: { kind: "fresh" }, members: { "candidate.json": member(), "controls.json": member(), "evidence.json": member(), "verdict.json": member() } }, opts)
  release({ reviewRoot, runId, mode: "delete" }, opts)
  if (!saved.ok) throw new Error(saved.reason)
  return `${codeHead}/${roundEntryName(round, saved.allocationId)}/${generationDirectoryName(saved.generationId)}`
}
