import { createHash, randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { validateEvidenceIdentity, type EvidenceIdentity } from "./review-evidence-identity"
import { type GitProfile, type GitRunner } from "./review-git"

export type RunArea = { root: string; repoKey: string; runKey: string; runId: string }
export type EvidenceStore = { gitDir: string; read: GitProfile; write: GitProfile }
export type WorkspaceRegistration = { id: string; kind: "snapshot" | "in-place"; path: string; head: string; created: string }
export const RUN_AREA_SCAN_LIMIT = 128
export const WORKSPACE_SCAN_LIMIT = 1024
type Marker = { repoKey: string; runKey: string; created: string }
const MARKER = "owner.json"
const RUN_AREA_CREATE_ATTEMPTS = 32
const KEY = /^[a-f0-9]{64}$/
const CAPTURE = /^capture-([a-f0-9]{64})-([a-f0-9]{64})-([a-f0-9]{32})$/
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const storeOperations = new Map<string, Promise<void>>()
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex")
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"

class AreaFailure extends Error {
  readonly reason = "not-owned"
  constructor() { super("not-owned") }
}

class ScanLimitFailure extends Error {}

function exists(path: string): boolean {
  try { fs.lstatSync(path); return true } catch (error) { if (absent(error)) return false; throw error }
}

function owned(stat: fs.Stats): boolean {
  return (typeof process.getuid !== "function" || stat.uid === process.getuid()) && (stat.mode & 0o022) === 0
}

function directory(path: string): void {
  const stat = fs.lstatSync(path)
  if (!stat.isDirectory() || !owned(stat) || fs.realpathSync(path) !== path) throw new AreaFailure()
}

function privateDirectory(path: string): void {
  if (!exists(path)) {
    try { fs.mkdirSync(path, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  }
  directory(path)
}

function file(path: string): Buffer {
  const stat = fs.lstatSync(path)
  if (!stat.isFile() || !owned(stat) || stat.nlink !== 1) throw new AreaFailure()
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const opened = fs.fstatSync(fd)
    if (!opened.isFile() || !owned(opened) || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1 || opened.size > 1024 * 1024) throw new AreaFailure()
    return fs.readFileSync(fd)
  } finally { fs.closeSync(fd) }
}

/** Only the configured cache base is canonicalized; tool-owned suffixes remain subject to strict checks before use. */
export function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir()
  const base = env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : join(home, ".cache")
  let ancestor = resolve(base)
  const suffix: string[] = []
  while (!exists(ancestor)) {
    suffix.unshift(basename(ancestor))
    ancestor = dirname(ancestor)
  }
  const canonical = fs.realpathSync(ancestor)
  if (!fs.statSync(canonical).isDirectory()) throw new AreaFailure()
  return join(canonical, ...suffix, "corvus", "review")
}

export function repositoryKey(stateDirectory: string): string {
  return digest(fs.realpathSync(stateDirectory))
}

export function deriveRunArea(stateDirectory: string, runId: string, env?: NodeJS.ProcessEnv): RunArea {
  if (typeof runId !== "string" || !runId.trim()) throw new TypeError("Expected a nonempty run id")
  const repoKey = repositoryKey(stateDirectory), runKey = digest(runId)
  return { root: join(cacheRoot(env), repoKey, runKey), repoKey, runKey, runId }
}

function levels(area: RunArea): string[] {
  if (!KEY.test(area.repoKey) || !KEY.test(area.runKey) || !isAbsolute(area.root)
    || dirname(area.root).split("/").pop() !== area.repoKey || area.root.split("/").pop() !== area.runKey) throw new AreaFailure()
  const repo = dirname(area.root), review = dirname(repo), corvus = dirname(review)
  if (review.split("/").pop() !== "review" || corvus.split("/").pop() !== "corvus") throw new AreaFailure()
  return [corvus, review, repo, area.root]
}

function marker(area: RunArea): Marker {
  for (const path of levels(area)) directory(path)
  let value: Marker
  try { value = JSON.parse(file(join(area.root, MARKER)).toString("utf8")) } catch { throw new AreaFailure() }
  if (!value || Object.keys(value).sort().join(",") !== "created,repoKey,runKey" || value.repoKey !== area.repoKey
    || value.runKey !== area.runKey || typeof value.created !== "string" || !Number.isFinite(Date.parse(value.created))) throw new AreaFailure()
  return value
}

/** ENOENT/EINVAL from repository-parent checks/creation or run mkdir retry up to 32 attempts, rechecking canonical ownership each time.
 * Exhaustion fails not-owned; other errors and ownership, mode or symlink mismatches fail immediately without override. */
export function createRunArea(stateDirectory: string, runId: string, o: { now?: () => Date; env?: NodeJS.ProcessEnv } = {}): RunArea {
  const area = deriveRunArea(stateDirectory, runId, o.env)
  const base = dirname(levels(area)[0])
  fs.mkdirSync(base, { recursive: true, mode: 0o700 })
  if (!fs.statSync(base).isDirectory() || fs.realpathSync(base) !== base) throw new AreaFailure()
  const parents = levels(area).slice(0, -1), repo = dirname(area.root)
  for (const path of parents.slice(0, -1)) privateDirectory(path)
  for (let attempt = 1; ; attempt++) {
    try {
      privateDirectory(repo)
      try { fs.mkdirSync(area.root, { mode: 0o700 }) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        marker(area)
        return area
      }
      break
    } catch (error) {
      if (!["ENOENT", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
      if (attempt === RUN_AREA_CREATE_ATTEMPTS) throw new AreaFailure()
    }
  }
  directory(area.root)
  fs.writeFileSync(join(area.root, MARKER), JSON.stringify({ repoKey: area.repoKey, runKey: area.runKey, created: (o.now?.() ?? new Date()).toISOString() }), { flag: "wx", mode: 0o600 })
  marker(area)
  return area
}

/** Canonical private tool-owned directories and matching owner markers gate access/removal before I/O; mismatch fails closed.
 * UID ownership is checked when getuid exists; mode, symlink and marker checks have no bypass. */
export function openRunArea(stateDirectory: string, runId: string, env?: NodeJS.ProcessEnv): { ok: true; area: RunArea } | { ok: false; reason: "absent" | "not-owned" } {
  try {
    const area = deriveRunArea(stateDirectory, runId, env)
    for (const path of levels(area)) {
      if (!exists(path)) return { ok: false, reason: "absent" }
      directory(path)
    }
    marker(area)
    return { ok: true, area }
  } catch { return { ok: false, reason: "not-owned" } }
}

/** Callback errors take precedence over cleanup failures; cleanup details are attached when possible, otherwise disclosed. */
export async function withEphemeralRunArea<T>(stateDirectory: string, fn: (area: RunArea) => Promise<T>, env?: NodeJS.ProcessEnv): Promise<T> {
  const runId = randomBytes(32).toString("hex"), area = createRunArea(stateDirectory, runId, { env })
  let callbackFailed = false, callbackError: unknown
  try { return await fn(area) }
  catch (error) { callbackFailed = true; callbackError = error; throw error }
  finally {
    let cleanup: { ok: false; reason: string } | undefined
    try {
      const result = releaseRunArea(stateDirectory, runId, env)
      if ("ok" in result) cleanup = result
    } catch { cleanup = { ok: false, reason: "not-owned" } }
    if (cleanup) {
      if (!callbackFailed) throw Object.assign(new AreaFailure(), { cleanupFailure: cleanup })
      try {
        if (callbackError === null || typeof callbackError !== "object" && typeof callbackError !== "function") throw new TypeError()
        Object.defineProperty(callbackError, "cleanupFailure", { value: cleanup, configurable: true })
      } catch { console.warn(`Ephemeral review cleanup failed (${cleanup.reason})`) }
    }
  }
}

function childDirectory(area: RunArea, ...names: string[]): string {
  marker(area)
  let path = area.root
  for (const name of names) { path = join(path, name); privateDirectory(path) }
  return path
}

function sourceObjectDirectory(commonDir: string | null): string | null {
  if (commonDir === null) return null
  if (!isAbsolute(commonDir)) throw new TypeError("Expected an absolute common directory")
  const objects = fs.realpathSync(join(commonDir, "objects"))
  if (!fs.statSync(objects).isDirectory() || /[\r\n\0]/.test(objects)) throw new TypeError("Invalid source object directory")
  return objects
}

function storeProfiles(area: RunArea): EvidenceStore {
  const gitDir = join(area.root, "store.git"), toolObjects = join(area.root, "objects")
  const config: readonly (readonly [string, string])[] = [["core.alternateRefsCommand", "true"]]
  return {
    gitDir,
    read: { cwd: gitDir, gitDir, alternates: [toolObjects], config },
    write: { cwd: gitDir, gitDir, objectDirectory: toolObjects, alternates: [], config },
  }
}

function bareConfiguration(path: string): void {
  let section = ""
  const values = new Map<string, string>()
  for (const line of file(path).toString("utf8").split(/\r?\n/)) {
    const text = line.trim()
    if (!text || text.startsWith("#") || text.startsWith(";")) continue
    const heading = /^\[(core|receive)\]$/i.exec(text)
    if (heading) { section = heading[1].toLowerCase(); continue }
    const entry = /^([A-Za-z][A-Za-z0-9]*)\s*=\s*([A-Za-z0-9]+)$/.exec(text)
    const key = `${section}.${entry?.[1].toLowerCase()}`
    if (!entry || values.has(key) || ![
      "core.repositoryformatversion", "core.filemode", "core.bare", "core.sharedrepository", "receive.denynonfastforwards",
      "core.ignorecase", "core.precomposeunicode", "core.symlinks",
    ].includes(key)) throw new AreaFailure()
    values.set(key, entry[2].toLowerCase())
  }
  if (values.get("core.repositoryformatversion") !== "0" || values.get("core.bare") !== "true"
    || !["true", "false"].includes(values.get("core.filemode") ?? "")
    || !["0600", "600", "0700", "700"].includes(values.get("core.sharedrepository") ?? "")
    || values.get("receive.denynonfastforwards") !== "true") throw new AreaFailure()
  for (const key of ["core.ignorecase", "core.precomposeunicode", "core.symlinks"]) {
    if (values.has(key) && !["true", "false"].includes(values.get(key)!)) throw new AreaFailure()
  }
}

function checkedStore(area: RunArea, sourceObjects?: string | null): EvidenceStore {
  marker(area)
  const store = storeProfiles(area), gitDir = store.gitDir, toolObjects = store.write.objectDirectory!
  for (const path of [gitDir, join(gitDir, "objects"), join(gitDir, "objects", "info"), join(gitDir, "objects", "pack"), join(gitDir, "refs"), toolObjects, join(toolObjects, "info"), join(toolObjects, "pack")]) directory(path)
  for (const path of [join(gitDir, "commondir"), join(gitDir, "gitdir"), join(gitDir, "config.worktree"), join(gitDir, "objects", "info", "http-alternates"), join(toolObjects, "info", "alternates"), join(toolObjects, "info", "http-alternates")]) {
    if (exists(path)) throw new AreaFailure()
  }
  bareConfiguration(join(gitDir, "config"))
  const head = file(join(gitDir, "HEAD")).toString("utf8")
  if (!/^(?:ref: refs\/[A-Za-z0-9_./-]+|[a-f0-9]{40})\n$/.test(head)
    || head.includes("..") || head.includes("//")) throw new AreaFailure()
  const text = file(join(gitDir, "objects", "info", "alternates")).toString("utf8"), lines = text.split("\n")
  if (lines.pop() !== "" || lines.length < 1 || lines.length > 2 || lines.at(-1) !== toolObjects) throw new AreaFailure()
  for (const path of lines) {
    if (!isAbsolute(path) || /[\r\n\0]/.test(path) || fs.realpathSync(path) !== path || !fs.statSync(path).isDirectory()) throw new AreaFailure()
  }
  if (lines.length === 2 && lines[0] === toolObjects) throw new AreaFailure()
  if (sourceObjects !== undefined && text !== [...(sourceObjects === null ? [] : [sourceObjects]), toolObjects].join("\n") + "\n") throw new AreaFailure()
  return store
}

async function openOrCreateStore(area: RunArea, runner: GitRunner, source: { commonDir: string | null }): Promise<EvidenceStore> {
  marker(area)
  const sourceObjects = sourceObjectDirectory(source.commonDir)
  const gitDir = join(area.root, "store.git"), toolObjects = join(area.root, "objects")
  if (/[\r\n\0]/.test(toolObjects)) throw new AreaFailure()
  if (exists(gitDir) || exists(toolObjects)) {
    try { return checkedStore(area, sourceObjects) } catch { throw new AreaFailure() }
  }
  for (const path of [gitDir, toolObjects]) {
    fs.mkdirSync(path, { mode: 0o700 })
    directory(path)
  }
  childDirectory(area, "objects", "info")
  childDirectory(area, "objects", "pack")
  await runner.read({ cwd: area.root }, ["init", "--bare", "--shared=0700", "--template=", gitDir])
  const secureTree = (path: string) => {
    directory(path)
    fs.chmodSync(path, 0o700)
    for (const entry of fs.readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) secureTree(child)
      else { file(child); fs.chmodSync(child, 0o600) }
    }
  }
  secureTree(gitDir)
  const info = childDirectory(area, "store.git", "objects", "info")
  fs.writeFileSync(join(info, "alternates"), [...(sourceObjects === null ? [] : [sourceObjects]), toolObjects].join("\n") + "\n", { flag: "wx", mode: 0o600 })
  return checkedStore(area, sourceObjects)
}

/** Owner markers, bare-store shape and exact alternates gate every open; mismatches fail closed before reuse.
 * Creation is serialized per area in this process; no option bypasses validation. */
export async function openEvidenceStore(area: RunArea, runner: GitRunner, source: { commonDir: string | null }): Promise<EvidenceStore> {
  const previous = storeOperations.get(area.root) ?? Promise.resolve()
  const operation = previous.then(() => openOrCreateStore(area, runner, source))
  const settled = operation.then(() => {}, () => {})
  storeOperations.set(area.root, settled)
  try { return await operation }
  finally { if (storeOperations.get(area.root) === settled) storeOperations.delete(area.root) }
}

export async function initEvidenceStore(area: RunArea, runner: GitRunner, source: { commonDir: string | null }): Promise<EvidenceStore> {
  return openEvidenceStore(area, runner, source)
}

function workspaceId(id: string): void {
  if (typeof id !== "string" || WORKSPACE_ID.exec(id)?.[0] !== id) throw new TypeError("Invalid workspace id")
}

function workspaceRegistration(value: unknown, expectedId?: string): WorkspaceRegistration {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Object.getOwnPropertySymbols(value).length || Object.getOwnPropertyNames(value).sort().join(",") !== "created,head,id,kind,path") throw new TypeError("Invalid workspace registration")
  const fields: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if (!("value" in descriptor) || !descriptor.enumerable) throw new TypeError("Invalid workspace registration")
    fields[key] = descriptor.value
  }
  if (typeof fields.id !== "string") throw new TypeError("Invalid workspace id")
  workspaceId(fields.id)
  if (expectedId !== undefined && fields.id !== expectedId || fields.kind !== "snapshot" && fields.kind !== "in-place"
    || typeof fields.path !== "string" || !isAbsolute(fields.path) || /[\0\r\n]/.test(fields.path)
    || typeof fields.head !== "string" || fields.head.length !== 40 || !/^[a-f0-9]{40}$/.test(fields.head)
    || typeof fields.created !== "string" || !Number.isFinite(Date.parse(fields.created))
    || new Date(fields.created).toISOString() !== fields.created) throw new TypeError("Invalid workspace registration")
  return fields as WorkspaceRegistration
}

/** Validated records and owner markers precede atomic replacement; invalid or redirected records fail closed without override. */
export function registerWorkspace(area: RunArea, registration: WorkspaceRegistration): void {
  const value = workspaceRegistration(registration), parent = childDirectory(area, "workspaces")
  const existing = readWorkspace(area, value.id)
  if (!existing.ok && existing.reason !== "absent") throw new AreaFailure()
  const path = join(parent, `${value.id}.json`), temporary = join(parent, `${value.id}.${randomBytes(16).toString("hex")}.tmp`)
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 })
    marker(area)
    directory(parent)
    fs.renameSync(temporary, path)
  } finally { fs.rmSync(temporary, { force: true }) }
}

/** Owner markers and filename-bound records gate reads; malformed, unowned or redirected files return invalid without override. */
export function readWorkspace(area: RunArea, id: string): { ok: true; registration: WorkspaceRegistration } | { ok: false; reason: "absent" | "invalid" } {
  try {
    workspaceId(id)
    marker(area)
    const parent = join(area.root, "workspaces"), path = join(parent, `${id}.json`)
    if (!exists(parent)) return { ok: false, reason: "absent" }
    directory(parent)
    if (!exists(path)) return { ok: false, reason: "absent" }
    return { ok: true, registration: workspaceRegistration(JSON.parse(file(path).toString("utf8")), id) }
  } catch { return { ok: false, reason: "invalid" } }
}

export function unregisterWorkspace(area: RunArea, id: string): { state: "removed" | "absent" } {
  workspaceId(id)
  const result = readWorkspace(area, id)
  if (!result.ok) {
    if (result.reason === "absent") return { state: "absent" }
    throw new AreaFailure()
  }
  marker(area)
  directory(join(area.root, "workspaces"))
  fs.unlinkSync(join(area.root, "workspaces", `${id}.json`))
  return { state: "removed" }
}

/** Creates only the private snapshots parent; the validated child path remains available for snapshot creation. */
export function snapshotDirectory(area: RunArea, id: string): string {
  workspaceId(id)
  const path = join(childDirectory(area, "snapshots"), id)
  if (exists(path)) directory(path)
  return path
}

export function newCaptureId(area: RunArea): string {
  const suffix = randomBytes(16).toString("hex")
  childDirectory(area, "captures", suffix)
  return `capture-${area.repoKey}-${area.runKey}-${suffix}`
}

export function captureDirectory(area: RunArea, captureId: string): string {
  const match = CAPTURE.exec(captureId)
  if (!match || match[1] !== area.repoKey || match[2] !== area.runKey) throw new TypeError("Unknown capture")
  marker(area)
  const parent = join(area.root, "captures"), path = join(parent, match[3])
  directory(parent)
  directory(path)
  return path
}

/** Located areas retain only the hashed run key; their raw runId is unavailable and returned as an empty string. */
export function locateCapture(stateDirectory: string, captureId: string, env?: NodeJS.ProcessEnv): { ok: true; area: RunArea; directory: string } | { ok: false; reason: "unknown" | "released" } {
  try {
    const match = CAPTURE.exec(captureId), repoKey = repositoryKey(stateDirectory)
    if (!match || match[1] !== repoKey) return { ok: false, reason: "unknown" }
    const area = { root: join(cacheRoot(env), repoKey, match[2]), repoKey, runKey: match[2], runId: "" }
    for (const path of levels(area)) {
      if (!exists(path)) return { ok: false, reason: "released" }
      directory(path)
    }
    return { ok: true, area, directory: captureDirectory(area, captureId) }
  } catch { return { ok: false, reason: "unknown" } }
}

/** Owner lookup permits missing capture data only for a separately validated view declaration. */
export function locateCaptureArea(stateDirectory: string, captureId: string): RunArea | null {
  try {
    const match = CAPTURE.exec(captureId), repoKey = repositoryKey(stateDirectory)
    if (!match || match[1] !== repoKey) return null
    const area = { root: join(cacheRoot(), repoKey, match[2]), repoKey, runKey: match[2], runId: "" }
    marker(area)
    return area
  } catch { return null }
}

/** Identity validation precedes atomic storage; malformed identities are rejected without a bypass. */
export function writeIdentityRecord(area: RunArea, identity: EvidenceIdentity): void {
  const result = validateEvidenceIdentity(identity)
  if (!result.ok) throw new TypeError(`Invalid evidence identity at ${result.pointer}: ${result.reason}`)
  const parent = childDirectory(area, "identities"), path = join(parent, `${identity.evidence_id}.json`)
  const temporary = join(parent, `${identity.evidence_id}.${randomBytes(16).toString("hex")}.tmp`)
  try {
    fs.writeFileSync(temporary, JSON.stringify(result.identity), { flag: "wx", mode: 0o600 })
    marker(area)
    directory(parent)
    fs.renameSync(temporary, path)
  } finally { fs.rmSync(temporary, { force: true }) }
}

function boundedEntries(path: string, limit: number): string[] {
  const directory = fs.opendirSync(path), names: string[] = []
  try {
    let entry: fs.Dirent | null
    while ((entry = directory.readSync()) !== null) {
      if (names.length >= limit) throw new ScanLimitFailure()
      names.push(entry.name)
    }
  } finally { directory.closeSync() }
  return names.sort()
}

/** Owner markers gate path lookup before context I/O; redirected directories fail closed, with no bypass. */
export function contextDirectory(area: RunArea, create = false): string {
  marker(area)
  if (create) return childDirectory(area, "context")
  const path = join(area.root, "context")
  if (exists(path)) directory(path)
  return path
}

/** Live markers and filename-bound validated identities are checked before context lookup; missing ownership returns no area. */
export function locateIdentityArea(stateDirectory: string, id: string): RunArea | null {
  if (!KEY.test(id)) return null
  for (const area of liveAreas(stateDirectory, undefined, RUN_AREA_SCAN_LIMIT)) {
    try {
      marker(area)
      const parent = join(area.root, "identities")
      directory(parent)
      const result = validateEvidenceIdentity(JSON.parse(file(join(parent, `${id}.json`)).toString("utf8")))
      if (result.ok && result.identity.evidence_id === id) return area
    } catch {}
  }
  return null
}

function liveAreas(stateDirectory: string, env?: NodeJS.ProcessEnv, limit?: number): RunArea[] {
  const repoKey = repositoryKey(stateDirectory), parent = join(cacheRoot(env), repoKey)
  const sample = { root: join(parent, "0".repeat(64)), repoKey, runKey: "0".repeat(64), runId: "" }
  for (const path of levels(sample).slice(0, -1)) {
    if (!exists(path)) return []
    directory(path)
  }
  return (limit === undefined ? fs.readdirSync(parent).sort() : boundedEntries(parent, limit))
    .filter(name => KEY.test(name)).map(runKey => ({ root: join(parent, runKey), repoKey, runKey, runId: "" }))
}

function repositoryResources(stateDirectory: string, env?: NodeJS.ProcessEnv): {
  stores: string[]; workspaces: { area: RunArea; registration: WorkspaceRegistration; storeGitDir: string | null }[]
} {
  const stores: string[] = [], workspaces: { area: RunArea; registration: WorkspaceRegistration; storeGitDir: string | null }[] = []
  let remaining = WORKSPACE_SCAN_LIMIT
  try {
    for (const area of liveAreas(stateDirectory, env, RUN_AREA_SCAN_LIMIT)) {
      try {
        marker(area)
        const parent = join(area.root, "workspaces")
        let names: string[] = []
        if (exists(parent)) {
          directory(parent)
          names = boundedEntries(parent, remaining)
          remaining -= names.length
        }
        let storeGitDir: string | null = null
        try { storeGitDir = checkedStore(area).gitDir } catch {}
        if (storeGitDir !== null) stores.push(storeGitDir)
        for (const name of names) {
          if (!name.endsWith(".json")) continue
          const result = readWorkspace(area, name.slice(0, -5))
          if (result.ok) workspaces.push({ area, registration: result.registration, storeGitDir })
        }
      } catch (error) { if (error instanceof ScanLimitFailure) throw error }
    }
    return { stores, workspaces }
  } catch { return { stores: [], workspaces: [] } }
}

/** Each fs-only scan rechecks markers, store shape and records; exceeding either scan cap revokes the whole result without override. */
export function listRepositoryWorkspaces(stateDirectory: string, env?: NodeJS.ProcessEnv): { area: RunArea; registration: WorkspaceRegistration; storeGitDir: string | null }[] {
  return repositoryResources(stateDirectory, env).workspaces
}

/** Store authority includes runs without workspaces and uses the same ownership checks and fail-closed scan caps. */
export function listRepositoryStores(stateDirectory: string, env?: NodeJS.ProcessEnv): string[] {
  return repositoryResources(stateDirectory, env).stores
}

/** Synchronous lookup admits only live owner markers and validated filename-bound identities; corrupt records fail closed. */
export function findIdentityRecord(stateDirectory: string, evidenceId: string, env?: NodeJS.ProcessEnv): { ok: true; identity: EvidenceIdentity } | { ok: false; reason: "unknown" | "invalid" } {
  if (!KEY.test(evidenceId)) return { ok: false, reason: "invalid" }
  let invalid = false
  try {
    for (const area of liveAreas(stateDirectory, env)) {
      try { marker(area) } catch { continue }
      const parent = join(area.root, "identities"), path = join(parent, `${evidenceId}.json`)
      try {
        if (!exists(parent)) continue
        directory(parent)
        if (!exists(path)) continue
        const result = validateEvidenceIdentity(JSON.parse(file(path).toString("utf8")))
        if (result.ok && result.identity.evidence_id === evidenceId) return { ok: true, identity: result.identity }
        invalid = true
      } catch { invalid = true }
    }
  } catch { invalid = true }
  return { ok: false, reason: invalid ? "invalid" : "unknown" }
}

function removeEmptyRepositoryDirectory(area: RunArea): void {
  try {
    for (const path of levels(area).slice(0, -1)) directory(path)
    fs.rmdirSync(dirname(area.root))
  } catch (error) {
    if (!absent(error) && !["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
  }
}

/** Markers and registrations gate removal; live snapshots or invalid ownership fail closed without override.
 * Empty parents are removed non-recursively after ownership checks; absent/nonempty parents are skipped, other cleanup errors fail not-owned. */
export function releaseRunArea(stateDirectory: string, runId: string, env?: NodeJS.ProcessEnv): { state: "released" | "absent" } | { ok: false; reason: "not-owned" | "workspaces-registered" } {
  const opened = openRunArea(stateDirectory, runId, env)
  if (!opened.ok) return opened.reason === "absent" ? { state: "absent" } : { ok: false, reason: "not-owned" }
  try {
    marker(opened.area)
    const parent = join(opened.area.root, "workspaces")
    if (exists(parent)) {
      directory(parent)
      for (const name of boundedEntries(parent, WORKSPACE_SCAN_LIMIT)) {
        const result = name.endsWith(".json") ? readWorkspace(opened.area, name.slice(0, -5)) : null
        if (!result?.ok) return { ok: false, reason: "not-owned" }
        if (result.registration.kind === "snapshot") return { ok: false, reason: "workspaces-registered" }
      }
    }
    fs.rmSync(opened.area.root, { recursive: true })
    removeEmptyRepositoryDirectory(opened.area)
    return { state: "released" }
  } catch { return { ok: false, reason: "not-owned" } }
}

/** Marker age and an empty registry gate pruning; any registration prevents it without override.
 * Canonical owned empty parents are removed non-recursively; absent/nonempty parents are skipped, other cleanup errors propagate.
 * Exceeding the repository scan cap prunes nothing, including the parent, and reports scan-limit. */
export function pruneStaleRunAreas(stateDirectory: string, o: { maxAgeMs: number; now?: () => Date; env?: NodeJS.ProcessEnv }): { pruned: string[]; kept: string[]; reason?: "scan-limit" } {
  if (!Number.isFinite(o.maxAgeMs) || o.maxAgeMs < 0) throw new TypeError("Expected a nonnegative maximum age")
  const result: { pruned: string[]; kept: string[] } = { pruned: [], kept: [] }, now = (o.now?.() ?? new Date()).getTime()
  if (!Number.isFinite(now)) throw new TypeError("Expected a valid pruning time")
  let areas: RunArea[]
  try { areas = liveAreas(stateDirectory, o.env, RUN_AREA_SCAN_LIMIT) }
  catch (error) {
    if (error instanceof ScanLimitFailure) return { pruned: [], kept: [], reason: "scan-limit" }
    if (absent(error)) areas = []
    else throw error
  }
  for (const area of areas) {
    try {
      const owner = marker(area), workspaces = join(area.root, "workspaces")
      if (exists(workspaces)) {
        directory(workspaces)
        const registry = fs.opendirSync(workspaces)
        try { if (registry.readSync() !== null) { result.kept.push(area.root); continue } }
        finally { registry.closeSync() }
      }
      if (now - Date.parse(owner.created) <= o.maxAgeMs) { result.kept.push(area.root); continue }
      marker(area)
      fs.rmSync(area.root, { recursive: true })
      result.pruned.push(area.root)
    } catch { result.kept.push(area.root) }
  }
  removeEmptyRepositoryDirectory(deriveRunArea(stateDirectory, "prune", o.env))
  return result
}
