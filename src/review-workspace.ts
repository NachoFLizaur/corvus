import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { checkGitFloor, createGitRunner, GitFailure, gitFailureReason, ownershipError, type GitProfile, type GitRunner, type GitRunResult } from "./review-git"
import { canonicalEvidenceJson } from "./review-evidence-identity"
import { closeReports } from "./review-detection"
import { quoteGitPath } from "./review-evidence-manifest"
import { captureLocalSnapshot, localSnapshotCommit } from "./review-local-snapshot"
import { createRunArea, findIdentityRecord, locateCapture, openEvidenceStore, openRunArea, readWorkspace, registerWorkspace, releaseRunArea, snapshotDirectory, unregisterWorkspace, WORKSPACE_SCAN_LIMIT, type EvidenceStore, type RunArea, type WorkspaceRegistration } from "./review-run-area"
import { blobBatches, treeEntries, type WorktreeOptions } from "./review-worktree"

export type WorkspaceInput = { op: "release"; runId: string } | { op: "acquire"; runId: string; evidence_id?: string; commit?: string; mode?: "auto" | "isolated"; registered?: true }
type Failure = { ok: false; reason: string; message?: string; path?: string; cleanup?: Failure | { ok: true; state: "removed" } }
export type WorkspaceResult = Failure | { ok: true; state: "released" | "absent"; removed: string[] }
  | { ok: true; kind: "none"; reason: string; mode: "auto" | "isolated" }
  | { ok: true; kind: "in-place" | "snapshot"; workspace: string; path: string; head: string; store: string; mode: "auto" | "isolated";
      drift: string | null; notice?: string; populated_files?: number; skipped?: { path: string; reason: "submodule" }[]; symlinks_as_files?: string[] }
type Reviewed = { commit: string; observed: string; local?: { id: string; head: string; worktree_tree: string } }
type Location = { root: string; admin: string; common: string; profile: GitProfile }
type Entry = ReturnType<typeof treeEntries>[number]
const operations = new Map<string, Promise<void>>()
const IN_PLACE_NOTICE = "In-place reads see the working directory as it is, including ignored files outside the reviewed commit."
const IN_PLACE_GIT_FLOOR = [2, 36, 0] as const
const NUL_WORKTREE_GIT_FLOOR = [2, 36, 0] as const
const versionAtLeast = (version: string, floor: readonly number[]) => (version.split(".").map((part, i) => Number(part) - floor[i]).find(value => value !== 0) ?? 0) >= 0
const exists = (path: string) => { try { fs.lstatSync(path); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error } }
class WorkspaceFailure extends Error {
  constructor(readonly result: Failure) { super(result.reason) }
}
function fail(reason: string, path?: string): never { throw new WorkspaceFailure({ ok: false, reason, ...(path ? { path } : {}) }) }
const checkTime = (runner: GitRunner) => { if (!runner.remainingMs()) fail("timeout") }
const reasonOf = (error: unknown): string => error instanceof WorkspaceFailure ? error.result.reason : error instanceof GitFailure ? error.reason
  : error && typeof error === "object" && "reason" in error && error.reason === "not-owned" ? "not-owned"
  : error && typeof error === "object" && "result" in error && typeof (error.result as Failure)?.reason === "string" ? (error.result as Failure).reason : "workspace-failed"

function runnerFor(options: WorktreeOptions, timeoutMs = options.timeoutMs, knownVersion?: string): GitRunner {
  const runner = createGitRunner({ timeoutMs, ...(options.exec ? { exec: (argv, execution) => new Promise((resolveResult, reject) => {
    const timer = setTimeout(() => reject(new GitFailure("timeout")), execution.timeoutMs)
    Promise.resolve().then(() => options.exec!(["git", ...argv], execution)).then(result => { clearTimeout(timer); resolveResult(result) }, error => { clearTimeout(timer); reject(error) })
  }) } : {}) })
  let version: Promise<GitRunResult> | undefined = knownVersion === undefined ? undefined
    : Promise.resolve({ code: 0, stdout: Buffer.from(`git version ${knownVersion}\n`), stderr: "", argv: ["--version"] })
  return { ...runner, run: (profile, args, io) => args.length === 1 && args[0] === "--version"
    ? version ??= runner.run(profile, args, io) : runner.run(profile, args, io) }
}

async function location(runner: GitRunner, cwd: string, area: RunArea): Promise<Location | null> {
  const profile = { cwd, indexFile: join(area.root, "unused-index") }
  const result = await runner.run(profile, ["rev-parse", "--git-common-dir", "--git-dir", "--show-toplevel"])
  if (result.code !== 0) {
    if (/^fatal: not a git repository \(or any of the parent directories\): \.git\s*$/.test(result.stderr)
      || /^fatal: not a git repository \(or any parent up to mount point [^\r\n]+\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.\s*$/.test(result.stderr)) return null
    throw new GitFailure(gitFailureReason(result.stderr), result.argv, result.stderr)
  }
  const paths = result.stdout.toString("utf8").trimEnd().split("\n")
  if (paths.length !== 3 || paths.some(path => !path || /[\0\r]/.test(path))) fail("repository-unavailable")
  const [common, admin, root] = paths.map(path => fs.realpathSync(resolve(cwd, path)))
  return { common, admin, root, profile: { ...profile, cwd: root, gitDir: admin } }
}

async function evidenceStore(area: RunArea, runner: GitRunner, common: string | null, requireExisting = false): Promise<EvidenceStore> {
  const path = join(area.root, "store.git")
  if (requireExisting && !exists(path)) fail("not-owned", path)
  const alternate = exists(path) ? regularFile(join(path, "objects", "info", "alternates")).trimEnd().split("\n") : null
  return openEvidenceStore(area, runner, { commonDir: alternate?.length === 1 ? null : common ?? (alternate?.length === 2 ? dirname(alternate[0]) : null) })
}

async function exactState(local: Location, area: RunArea, store: EvidenceStore, reviewed: Reviewed, runner: GitRunner): Promise<string | null> {
  try {
    if (local.admin !== local.common) return "linked-worktree"
    const head = (await runner.read(local.profile, ["rev-parse", "--verify", "HEAD"])).toString("utf8").trim()
    if (head !== reviewed.commit && head !== reviewed.observed) return "HEAD moved"
    const fresh = await captureLocalSnapshot({ repoRoot: local.root, base: head, area, store, runner })
    if (!fresh.ok) return fresh.reason
    if (!fresh.in_place_eligible) return "unsupported index"
    if (fresh.observed_head !== head) return "HEAD moved"
    if (fresh.untracked) return "untracked files"
    if (fresh.dirty || fresh.index_tree !== fresh.worktree_tree || fresh.index_tree !== fresh.head_tree) return "tree dirty"
    if (fresh.disclosures.some(item => item.kind !== "assume-unchanged")) return "disk state unverifiable"
    if (reviewed.local && fresh.snapshot.id !== reviewed.local.id) return "snapshot id changed"
    if ((await runner.read(local.profile, ["rev-parse", "--verify", "HEAD"])).toString("utf8").trim() !== head) return "HEAD moved"
    checkTime(runner)
    return null
  } catch (error) { return reasonOf(error) === "timeout" ? "check timed out" : "state unverifiable" }
}

function privateDirectory(path: string): void {
  const stat = fs.lstatSync(path)
  if (!stat.isDirectory() || fs.realpathSync(path) !== path || stat.mode & 0o022
    || typeof process.getuid === "function" && stat.uid !== process.getuid()) fail("not-owned", path)
}

function regularFile(path: string): string {
  const stat = fs.lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o022 || stat.size > 1024 * 1024
    || typeof process.getuid === "function" && stat.uid !== process.getuid()) fail("not-owned", path)
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const opened = fs.fstatSync(fd)
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1) fail("not-owned", path)
    return fs.readFileSync(fd, "utf8")
  } finally { fs.closeSync(fd) }
}

function snapshotAdmin(store: EvidenceStore, path: string): string {
  privateDirectory(path)
  const pointer = /^gitdir: (.+)\n$/.exec(regularFile(join(path, ".git")))
  const parent = join(store.gitDir, "worktrees")
  privateDirectory(parent)
  if (!pointer || !isAbsolute(pointer[1]) || dirname(pointer[1]) !== parent) fail("not-owned", path)
  const admin = pointer[1]
  privateDirectory(admin)
  if (regularFile(join(admin, "gitdir")).trimEnd() !== join(path, ".git")
    || resolve(admin, regularFile(join(admin, "commondir")).trimEnd()) !== store.gitDir) fail("not-owned", path)
  return admin
}

async function worktrees(store: EvidenceStore, runner: GitRunner, expectedPaths: string[] = []) {
  const floor = await checkGitFloor(runner, store.gitDir)
  if (!floor.ok) fail("git-unsupported")
  const nul = versionAtLeast(floor.version, NUL_WORKTREE_GIT_FLOOR), expected = [store.gitDir, ...expectedPaths]
  const bytes = await runner.read({ cwd: store.gitDir }, [`--git-dir=${store.gitDir}`, "worktree", "list", "--porcelain", ...(nul ? ["-z"] : [])])
  const records: { path: string; head?: string; detached: boolean }[] = []
  for (const field of bytes.toString("utf8").split(nul ? "\0" : "\n")) {
    if (field.startsWith("worktree ")) {
      const path = field.slice(9)
      records.push({ path: nul ? path : expected.find(value => value === path || quoteGitPath(value) === path) ?? path, detached: false })
    }
    else if (field.startsWith("HEAD ") && records.length) records.at(-1)!.head = field.slice(5)
    else if (field === "detached" && records.length) records.at(-1)!.detached = true
  }
  return records
}

async function verifySnapshot(area: RunArea, record: WorkspaceRegistration, store: EvidenceStore, runner: GitRunner): Promise<void> {
  try {
    if (record.path !== snapshotDirectory(area, record.id)) fail("not-owned", record.path)
    const admin = snapshotAdmin(store, record.path)
    const registered = (await worktrees(store, runner, [record.path])).filter(item => item.path === record.path)
    if (registered.length !== 1 || !registered[0].detached || registered[0].head !== record.head) fail("not-owned", record.path)
    const head = await runner.read({ cwd: store.gitDir, gitDir: admin, indexFile: join(admin, "index") }, ["rev-parse", "--verify", "HEAD"])
    if (head.toString("utf8").trim() !== record.head) fail("not-owned", record.path)
  } catch { fail("not-owned", record.path) }
}

function snapshotFiles(path: string, runner: GitRunner): { files: string[]; directories: string[] } {
  const files: string[] = [], directories: string[] = [], queue = [path]
  while (queue.length) {
    checkTime(runner)
    const current = queue.pop()!
    privateDirectory(current); directories.push(current)
    for (const name of fs.readdirSync(current)) {
      checkTime(runner)
      const child = join(current, name), stat = fs.lstatSync(child)
      if (stat.isDirectory()) { privateDirectory(child); queue.push(child) }
      else if (stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o022)
        && (typeof process.getuid !== "function" || stat.uid === process.getuid())) files.push(child)
      else fail("not-owned", child)
      if (files.length + directories.length + queue.length > 200_001) fail("tree-too-large")
    }
  }
  return { files, directories }
}

function permissions(path: string, writable: boolean, runner: GitRunner): void {
  const { files, directories } = snapshotFiles(path, runner)
  if (writable) for (const directory of directories) fs.chmodSync(directory, 0o700)
  for (const file of files) { checkTime(runner); fs.chmodSync(file, writable ? 0o600 : fs.lstatSync(file).mode & 0o111 ? 0o555 : 0o444) }
  if (!writable) for (const directory of directories.reverse()) { checkTime(runner); fs.chmodSync(directory, 0o555) }
}

async function removeSnapshot(area: RunArea, record: WorkspaceRegistration, store: EvidenceStore, runner: GitRunner): Promise<void> {
  await verifySnapshot(area, record, store, runner)
  permissions(record.path, true, runner)
  await runner.read({ cwd: store.gitDir }, [`--git-dir=${store.gitDir}`, "worktree", "remove", "--force", record.path])
  if (exists(record.path) || (await worktrees(store, runner, [record.path])).some(item => item.path === record.path)) fail("cleanup-verification-failed", record.path)
}

async function populate(path: string, entries: Entry[], store: EvidenceStore, runner: GitRunner): Promise<number> {
  let written = 0
  for (const batch of blobBatches(entries)) {
    const bytes = await runner.read(store.read, ["cat-file", "--batch"], { input: Buffer.from(batch.map(entry => `${entry.sha}\n`).join("")) })
    let cursor = 0
    for (const entry of batch) {
      checkTime(runner)
      const newline = bytes.indexOf(10, cursor), header = bytes.subarray(cursor, newline).toString("ascii").split(" ")
      if (newline < 0 || header.length !== 3 || header[0] !== entry.sha || header[1] !== "blob" || Number(header[2]) !== entry.size
        || newline + 1 + entry.size >= bytes.length || bytes[newline + 1 + entry.size] !== 10) fail("invalid-blob")
      let parent = path
      for (const component of entry.path.split("/").slice(0, -1)) {
        parent = join(parent, component)
        if (!exists(parent)) fs.mkdirSync(parent, { mode: 0o700 })
        privateDirectory(parent)
      }
      fs.writeFileSync(join(path, entry.path), bytes.subarray(newline + 1, newline + 1 + entry.size), { flag: "wx", mode: entry.mode === "100755" ? 0o700 : 0o600 })
      written++; cursor = newline + 2 + entry.size
    }
    if (cursor !== bytes.length) fail("invalid-blob")
  }
  return written
}

function registrations(area: RunArea): WorkspaceRegistration[] {
  const parent = join(area.root, "workspaces"), records: WorkspaceRegistration[] = []
  if (!exists(parent)) return records
  privateDirectory(parent)
  const directory = fs.opendirSync(parent)
  try {
    let entry: fs.Dirent | null
    while ((entry = directory.readSync()) !== null) {
      if (records.length >= WORKSPACE_SCAN_LIMIT || !entry.name.endsWith(".json")) fail("not-owned", parent)
      const record = readWorkspace(area, entry.name.slice(0, -5))
      if (!record.ok) fail("not-owned", join(parent, entry.name))
      records.push(record.registration)
    }
  } finally { directory.closeSync() }
  return records.sort((a, b) => a.id.localeCompare(b.id))
}

async function release(state: string, input: Extract<WorkspaceInput, { op: "release" }>, options: WorktreeOptions): Promise<WorkspaceResult> {
  const opened = openRunArea(state, input.runId)
  if (!opened.ok) return opened.reason === "absent" ? { ok: true, state: "absent", removed: [] } : fail("not-owned")
  closeReports(opened.area)
  const area = opened.area, records = registrations(area), snapshots = records.filter(record => record.kind === "snapshot")
  const parent = join(area.root, "snapshots")
  if (exists(parent)) {
    privateDirectory(parent)
    for (const name of fs.readdirSync(parent)) if (!snapshots.some(record => record.id === name)) fail("not-owned", join(parent, name))
  }
  const runner = runnerFor(options)
  let store: EvidenceStore | undefined
  if (snapshots.length || exists(join(area.root, "store.git"))) {
    if (!(await checkGitFloor(runner, options.cwd ?? state)).ok) fail("git-unsupported")
    const local = await location(runner, options.cwd ?? state, area)
    store = await evidenceStore(area, runner, local?.common ?? null, true)
    for (const record of snapshots) { await verifySnapshot(area, record, store, runner); snapshotFiles(record.path, runner) }
    const listed = await worktrees(store, runner, snapshots.map(record => record.path))
    if (listed.some(item => item.path !== store!.gitDir && !snapshots.some(record => record.path === item.path))) fail("not-owned")
  }
  const removed: string[] = []
  for (const record of records) {
    if (record.kind === "snapshot") await removeSnapshot(area, record, store!, runner)
    unregisterWorkspace(area, record.id); removed.push(record.id)
  }
  const result = releaseRunArea(state, input.runId)
  if ("ok" in result) return result
  return { ok: true, state: result.state, removed }
}

async function acquire(state: string, input: Extract<WorkspaceInput, { op: "acquire" }>, options: WorktreeOptions): Promise<WorkspaceResult> {
  const mode = input.mode ?? "auto", none = (reason: string): WorkspaceResult => ({ ok: true, kind: "none", reason, mode })
  const record = input.evidence_id ? findIdentityRecord(state, input.evidence_id) : null
  if (record && !record.ok) return fail(`evidence-${record.reason}`)
  const identity = record?.ok ? record.identity : null
  if (identity && "unavailable" in identity.patch) return none("patch-unavailable")
  if (identity && "source" in identity.patch && identity.patch.source === "api-bracketed") return none("api-bracketed")
  const area = createRunArea(state, input.runId), runner = runnerFor(options), cwd = options.cwd ?? state
  const floor = await checkGitFloor(runner, cwd)
  if (!floor.ok) return none("git-unsupported")
  const local = await location(runner, cwd, area)
  if (!local && input.commit) return none("repository-unavailable")
  if (identity && "id" in identity.patch) {
    const captured = locateCapture(state, identity.patch.id)
    if (!captured.ok) return none("objects-unavailable")
  }
  const store = await evidenceStore(area, runner, local?.common ?? null)
  const reviewed: Reviewed = { commit: identity?.code_head ?? input.commit!, observed: identity?.mode === "pr" ? identity.observed_head : identity?.local_snapshot?.head ?? input.commit!,
    ...(identity?.local_snapshot ? { local: identity.local_snapshot } : {}) }
  if (input.commit && (await runner.run(local!.profile, ["cat-file", "-e", `${input.commit}^{commit}`])).code !== 0) return none("objects-unavailable")
  const target = reviewed.local?.worktree_tree ?? reviewed.commit
  if ((await runner.run(store.read, ["cat-file", "-e", `${target}^{tree}`])).code !== 0
    || (await runner.run(store.read, ["cat-file", "-e", `${reviewed.local?.head ?? reviewed.commit}^{commit}`])).code !== 0) return none("objects-unavailable")
  let id = createHash("sha256").update(canonicalEvidenceJson({ commit: reviewed.commit, ...(reviewed.local ? { local: reviewed.local } : {}) })).digest("hex"), existing = readWorkspace(area, id)
  if ((mode === "isolated" || !local || !versionAtLeast(floor.version, IN_PLACE_GIT_FLOOR)) && existing.ok && existing.registration.kind === "in-place") { id += "-isolated"; existing = readWorkspace(area, id) }
  if (input.registered && readWorkspace(area, `${id}-isolated`).ok) { id += "-isolated"; existing = readWorkspace(area, id) }
  if (input.registered && !existing.ok) return none("workspace-absent")
  const inspect = () => !local ? Promise.resolve("repository-unavailable") : !versionAtLeast(floor.version, IN_PLACE_GIT_FLOOR) ? Promise.resolve("git-unsupported")
    : exactState(local, area, store, reviewed, runnerFor(options, Math.max(1, Math.floor(runner.remainingMs() / 2)), floor.version))
  if (existing.ok) {
    const registered = existing.registration
    if (registered.kind === "in-place") {
      if (!local || registered.path !== local.root || registered.head !== reviewed.commit) fail("not-owned", registered.path)
      return { ok: true, kind: registered.kind, workspace: id, path: registered.path, head: registered.head, store: store.gitDir, drift: await inspect(), notice: IN_PLACE_NOTICE, mode }
    }
    await verifySnapshot(area, registered, store, runner)
    return { ok: true, kind: registered.kind, workspace: id, path: registered.path, head: registered.head, store: store.gitDir, drift: null, mode }
  }
  if (existing.reason !== "absent") fail("not-owned")
  if (local && mode === "auto" && await inspect() === null) {
    registerWorkspace(area, { id, kind: "in-place", path: local.root, head: reviewed.commit, created: new Date().toISOString() })
    return { ok: true, kind: "in-place", workspace: id, path: local.root, head: reviewed.commit, store: store.gitDir, drift: null, notice: IN_PLACE_NOTICE, mode }
  }
  const listing = await runner.run(store.read, ["ls-tree", "-r", "-l", "-z", target])
  if (listing.code !== 0 || listing.stdout.toString("utf8").split("\0").some(line => /^[0-7]{6} blob [a-f0-9]{40} +BAD\t/.test(line))) return none("objects-unavailable")
  const entries = treeEntries(listing.stdout)
  blobBatches(entries)
  const objects = [...new Set(entries.filter(entry => entry.type === "blob").map(entry => entry.sha))]
  const checks = await runner.run(store.read, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: Buffer.from(objects.map(oid => `${oid}\n`).join("")) })
  if (checks.code !== 0 || checks.stdout.toString("utf8").split("\n").filter(Boolean).some(line => !/^[a-f0-9]{40} blob$/.test(line))) return none("objects-unavailable")
  const commit = reviewed.local ? await localSnapshotCommit({ runner, store, head: reviewed.local.head, worktree_tree: reviewed.local.worktree_tree }) : reviewed.commit
  const path = snapshotDirectory(area, id)
  if (exists(path) || (await worktrees(store, runner, [path])).some(item => item.path === path)) fail("not-owned", path)
  const registration: WorkspaceRegistration = { id, kind: "snapshot", path, head: commit, created: new Date().toISOString() }
  let created = false, registered = false
  try {
    await runner.read({ cwd: store.gitDir }, [`--git-dir=${store.gitDir}`, "worktree", "add", "--detach", "--no-checkout", path, commit])
    created = true
    const admin = snapshotAdmin(store, path)
    await runner.read({ ...store.read, indexFile: join(admin, "index") }, ["read-tree", commit])
    const populated = await populate(path, entries, store, runner)
    await verifySnapshot(area, registration, store, runner)
    permissions(path, false, runner)
    registerWorkspace(area, registration); registered = true
    return { ok: true, kind: "snapshot", workspace: id, path, head: commit, store: store.gitDir, populated_files: populated,
      skipped: entries.filter(entry => entry.type === "commit").map(entry => ({ path: entry.path, reason: "submodule" })),
      symlinks_as_files: entries.filter(entry => entry.mode === "120000").map(entry => entry.path), drift: null, mode }
  } catch (error) {
    const result: Failure = { ok: false, reason: reasonOf(error), path }
    try {
      const cleanup = runnerFor(options, undefined, floor.version)
      if (created) {
        await removeSnapshot(area, registration, store, cleanup)
        if (registered) unregisterWorkspace(area, id)
        result.cleanup = { ok: true, state: "removed" }
      } else if (exists(path) || (await worktrees(store, cleanup, [path])).some(item => item.path === path)) result.cleanup = { ok: false, reason: "creation-not-confirmed", path }
    } catch (error) { result.cleanup = { ok: false, reason: reasonOf(error), path } }
    return result
  }
}

/** Host scope and run records gate I/O; derived paths, backlinks and detached HEAD are rechecked before removal; mismatches remove nothing.
 * Git version, frozen trees, HEAD and a disclosure allowlist gate in-place registration/reuse; absent checkouts or unknown states isolate, existing drift is reported.
 * Only fully read assume-unchanged disclosures are exempt; no input bypasses guards. Serialization is process-local; filesystem races remain. */
export async function runWorkspace(input: WorkspaceInput, options: WorktreeOptions): Promise<WorkspaceResult> {
  const state = options.stateDirectory ?? options.cwd
  if (!state || !isAbsolute(state) || /[\0\r\n]/.test(state)) return { ok: false, reason: "state-directory-unavailable" }
  const key = `${fs.realpathSync(state)}\0${input.runId}`, previous = operations.get(key) ?? Promise.resolve()
  const operation = previous.then(() => input.op === "release" ? release(state, input, options) : acquire(state, input, options))
    .catch((error): WorkspaceResult => ({ ok: false, reason: reasonOf(error), message: error instanceof GitFailure && error.reason === "repository-ownership" ? ownershipError(error.stderr) : undefined,
      ...(error instanceof WorkspaceFailure && error.result.path ? { path: error.result.path } : {}) }))
  const settled = operation.then(() => {})
  operations.set(key, settled)
  try { return await operation }
  finally { if (operations.get(key) === settled) operations.delete(key) }
}
