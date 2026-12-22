import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { gitCommitReader, resolveCodeHead, type CommitReader } from "./review-code-head"
import { acquirePrObjects, githubFetchUrl, MERGE_BASE_UNAVAILABLE_GAP, MERGE_BASE_UNVERIFIED_GAP, type PrCompareApi, type PrHeadsApi } from "./review-evidence-acquire"
import { captureApiBracketed, captureTrees, openCapture, patchSummary, type CaptureManifest, type PrFilesApi } from "./review-evidence-capture"
import { resolveCoordinates } from "./review-evidence-coordinates"
import { indexedPages, recordDelivery, validUnit } from "./review-evidence-coverage"
import { captureFrozenContext, frozenContextGaps, type ContextApi, type FrozenContextSummary } from "./review-evidence-context"
import { canonicalEvidenceJson, isMergeBaseUniquenessUnverified, localSnapshotIdOf, sealEvidenceIdentity, type EvidenceIdentity, type EvidenceIdentityFields, type EvidenceKey, type EvidencePatch, type IdentityUnavailableReason } from "./review-evidence-identity"
import { sliceHunk } from "./review-evidence-manifest"
import { checkGitFloor, createGitRunner, GIT_FLOOR, mergeBaseOutcome, type GitExec, type GitProfile, type GitRunner } from "./review-git"
import { captureLocalSnapshot, type LocalDisclosure } from "./review-local-snapshot"
import { captureDirectory, createRunArea, findIdentityRecord, locateCapture, newCaptureId, openEvidenceStore, pruneStaleRunAreas, writeIdentityRecord, type RunArea } from "./review-run-area"
import { REVIEW_LOCATION_ARGS } from "./review-state-root"

export const EVIDENCE_RESPONSE_MAX_BYTES = 32 * 1024
export const EVIDENCE_CAPTURE_MAX_BYTES = 64 * 1024 * 1024
export const EVIDENCE_CURSOR_VERSION = 2
// Three safe-integer slice bounds and four delimiters add 52 code units to the path.
export const EVIDENCE_COORDINATE_MAX_LENGTH = 1024 + 52
export type CaptureInput = { runId: string; name: string } & (
  { mode?: "pr"; owner: string; pr: number; head_sha: string; base_sha: string }
  | { mode: "local"; cwd?: string; base?: string; committed_range?: true })
export type InventoryInput = { capture: string; cursor?: string }
export type EvidenceInput = InventoryInput & { coordinates: string[]; resolve_only?: boolean; page?: number; unit?: string }
export type EvidenceOptions = { stateDirectory?: string; cwd?: string; timeoutMs?: number; gitExec?: GitExec; sessionId?: string; agent?: string }
export type CaptureApi = PrHeadsApi & PrCompareApi & PrFilesApi & { commitReader: CommitReader; context?: ContextApi }
type Totals = { files: number; reviewable_files: number; hunks: number; bytes: number }
export type CaptureSuccess = {
  ok: true; evidence_id: string; evidence: EvidenceIdentity; capture: string | null; staged_capture?: string
  source: "git-objects" | "api-bracketed"; totals: Totals; gaps: string[]; disclosures?: LocalDisclosure[]
  context: FrozenContextSummary | null
  store: string | null; git_version: string | null; pruned: string[]; prune_reason?: "scan-limit"; workspace_hint?: "unavailable"
}
export type CaptureFailure = { ok: false; reason: string; evidence: EvidenceKey; gaps: string[]; paths?: string[]; git_version?: string | null; git_floor?: string; local_git_floor?: string; pruned?: string[]; prune_reason?: "scan-limit" }
type Item = Record<string, unknown> & { text?: string }
type CoordinateIssue = { coordinate: string; error: string; reason?: string; expected?: string }
export type ReadFailure = { ok: false; reason: string; pages?: number }
export type InventorySuccess = { ok: true; capture: string; source: string; complete: boolean; next?: string; files: Item[]; totals: Totals; gaps: string[] }
export type EvidenceSuccess = { ok: true; capture: string; complete: boolean; next?: string; items: Item[]; errors: CoordinateIssue[]; bytes: number; page: number; pages: number; receipt?: string }
type Position = { index: number; offset: number; part: number; old?: number; right?: number; kept?: boolean }
const remembered = new Map<string, string>()
const totals = (manifest: CaptureManifest): Totals => ({ files: manifest.files.length, reviewable_files: manifest.reviewable_files, hunks: manifest.hunks, bytes: manifest.bytes })
export const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8")
export const digest = (value: unknown) => createHash("sha256").update(canonicalEvidenceJson(value)).digest("hex")
const key = (stateDirectory: string, id: string) => `${fs.realpathSync(stateDirectory)}\0${id}`

class OperationFailure extends Error {
  constructor(readonly reason: string, readonly unavailable: IdentityUnavailableReason) { super(reason) }
}

function ownedArea<T>(operation: () => T): T {
  try { return operation() } catch { throw new OperationFailure("run-area-unavailable", "repository-unavailable") }
}

/** Live fs-only records are the persistence oracle; remembered ownership only distinguishes released records, never admits one. */
export function resolveEvidenceRecord(stateDirectory: string, id: string): ReturnType<typeof findIdentityRecord> | { ok: false; reason: "released" } {
  const result = findIdentityRecord(stateDirectory, id)
  try {
    const cacheKey = key(stateDirectory, id)
    if (result.ok) {
      if ("id" in result.identity.patch) {
        const location = locateCapture(stateDirectory, result.identity.patch.id)
        if (location.ok) remembered.set(cacheKey, location.area.root)
      }
    } else {
      const area = remembered.get(cacheKey)
      if (area && !fs.existsSync(area)) return { ok: false, reason: "released" }
    }
  } catch {}
  return result
}

async function location(runner: GitRunner, cwd: string, area: RunArea, _relativePaths = false): Promise<{ common: string; root: string; profile: GitProfile } | null> {
  const profile = { cwd, indexFile: join(area.root, "unused-index") }
  try {
    const result = await runner.run(profile, [...REVIEW_LOCATION_ARGS])
    const paths = result.stdout.toString("utf8").trimEnd().split("\n")
    if (result.code !== 0 || paths.length !== 3 || paths.some(path => !path || /[\0\r]/.test(path))) return null
    const [common, admin, root] = paths.map(path => fs.realpathSync(resolve(cwd, path)))
    return { common, root, profile: { ...profile, cwd: root, gitDir: admin } }
  } catch { return null }
}

async function prSource(runner: GitRunner, cwd: string, area: RunArea, owner: string, name: string) {
  const fallback = { commonDir: null, fetchUrl: `https://github.com/${owner}/${name}.git` }
  const local = await location(runner, cwd, area)
  if (!local) return fallback
  try {
    const remotes = (await runner.read(local.profile, ["remote"])).toString("utf8").trimEnd().split("\n")
    for (const remote of remotes) {
      if (!remote || remote.startsWith("-") || /[\0\r\n]/.test(remote)) continue
      const urls = await runner.run(local.profile, ["remote", "get-url", "--all", remote])
      if (urls.code !== 0) continue
      for (const url of urls.stdout.toString("utf8").trimEnd().split("\n")) {
        const admitted = githubFetchUrl(url, owner, name)
        if (admitted) return { commonDir: local.common, fetchUrl: admitted }
      }
    }
  } catch {}
  return fallback
}

function reusableIdentity(stateDirectory: string, area: RunArea, identity: EvidenceIdentity): EvidenceIdentity {
  const comparable = (value: EvidenceIdentity) => canonicalEvidenceJson({ ...value, evidence_id: "", patch: "id" in value.patch ? { ...value.patch, id: "" } : value.patch })
  const wanted = comparable(identity), directory = join(area.root, "identities")
  try {
    for (const name of fs.readdirSync(directory).sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const result = findIdentityRecord(stateDirectory, name.slice(0, -5))
      if (!result.ok || comparable(result.identity) !== wanted) continue
      if ("id" in result.identity.patch) {
        const capture = openCapture(captureDirectory(area, result.identity.patch.id))
        if (canonicalEvidenceJson(patchSummary(capture.manifest)) !== canonicalEvidenceJson(result.identity.patch)) continue
      }
      return result.identity
    }
  } catch {}
  return identity
}

export type CaptureViews = { schema: "capture-views/1"; evidence_id: string; primary: string; staged: { capture: string; manifest: CaptureManifest; unavailable?: string }; sha256: string }
const CAPTURE_VIEWS_MAX_BYTES = 64 * 1024 * 1024

/** Checksummed declarations bind a secondary handle to a live identity before fallback metadata can be used. */
export function readCaptureViews(area: RunArea, identity: EvidenceIdentity): { ok: true; record: CaptureViews } | { ok: false; reason: "absent" | "invalid" } {
  const path = join(area.root, "capture-views", `${identity.evidence_id}.json`)
  try {
    if (!fs.existsSync(path)) return { ok: false, reason: "absent" }
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    let value: CaptureViews
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size > CAPTURE_VIEWS_MAX_BYTES) return { ok: false, reason: "invalid" }
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(fd))) as CaptureViews
    } finally { fs.closeSync(fd) }
    const { sha256, ...body } = value, manifest = value.staged?.manifest
    if (value.schema !== "capture-views/1" || value.evidence_id !== identity.evidence_id || !("id" in identity.patch) || value.primary !== identity.patch.id
      || sha256 !== digest(body) || !value.staged.capture.startsWith(`capture-${area.repoKey}-${area.runKey}-`) || !/^[a-f0-9]{32}$/.test(value.staged.capture.slice(-32))
      || manifest?.policy !== "canonical-patch/1" || manifest.capture_id !== value.staged.capture || !Array.isArray(manifest.files)
      || identity.mode !== "local" || manifest.head !== identity.local_snapshot?.index_tree) return { ok: false, reason: "invalid" }
    return { ok: true, record: value }
  } catch { return { ok: false, reason: "invalid" } }
}

function publishCaptureViews(area: RunArea, identity: EvidenceIdentity, staged: string, fallback?: CaptureManifest, unavailable?: string): void {
  const existing = readCaptureViews(area, identity)
  if (existing.ok) { if (existing.record.staged.capture !== staged) throw new Error("capture-view-invalid"); return }
  if (existing.reason === "invalid" || !("id" in identity.patch)) throw new Error("capture-view-invalid")
  const manifest = fallback ?? openCapture(captureDirectory(area, staged)).manifest
  const body = { schema: "capture-views/1" as const, evidence_id: identity.evidence_id, primary: identity.patch.id, staged: { capture: staged, manifest, ...(unavailable ? { unavailable } : {}) } }
  const bytes = canonicalEvidenceJson({ ...body, sha256: digest(body) })
  if (Buffer.byteLength(bytes) > CAPTURE_VIEWS_MAX_BYTES) throw new Error("capture-view-limit")
  const directory = join(area.root, "capture-views")
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (fs.realpathSync(directory) !== directory || !fs.lstatSync(directory).isDirectory()) throw new Error("capture-view-invalid")
  const temporary = join(directory, `pending-${randomUUID()}`), path = join(directory, `${identity.evidence_id}.json`)
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 })
    try { fs.linkSync(temporary, path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const winner = readCaptureViews(area, identity)
      if (!winner.ok || winner.record.staged.capture !== staged) throw new Error("capture-view-invalid")
    }
  } finally { fs.rmSync(temporary, { force: true }) }
}

function reusableStaged(area: RunArea, identity: EvidenceIdentity, base: string, head: string): string | undefined {
  const declared = readCaptureViews(area, identity)
  if (declared.ok) return declared.record.staged.capture
  if (declared.reason === "invalid") throw new OperationFailure("capture-unavailable", "repository-unavailable")
  const candidates: { id: string; created: number }[] = []
  for (const suffix of fs.readdirSync(join(area.root, "captures"))) {
    if (!/^[a-f0-9]{32}$/.test(suffix)) continue
    const path = join(area.root, "captures", suffix), manifestPath = join(path, "manifest.json")
    if (!fs.existsSync(manifestPath)) continue
    const manifest = openCapture(path).manifest
    if (manifest.base === base && manifest.head === head) candidates.push({ id: manifest.capture_id, created: fs.statSync(manifestPath).birthtimeMs })
  }
  return candidates.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))[0]?.id
}

/** Host state ownership and exact admitted revisions precede acquisition; failures downgrade identity or patch, never substitute a live tip. */
export async function captureEvidence(input: CaptureInput, options: EvidenceOptions, api?: CaptureApi): Promise<CaptureSuccess | CaptureFailure> {
  const stateDirectory = options.stateDirectory
  const refuse = (reason: string, unavailable: IdentityUnavailableReason, gaps: string[] = [], extra: Partial<CaptureFailure> = {}): CaptureFailure => ({ ok: false, reason, evidence: { unavailable }, gaps, ...extra })
  if (!stateDirectory || !isAbsolute(stateDirectory)) return refuse("state-directory-unavailable", "repository-unavailable")
  let gitVersion: string | null = null, pruned: string[] = [], pruneReason: "scan-limit" | undefined
  try {
    const pruning = ownedArea(() => pruneStaleRunAreas(stateDirectory, { maxAgeMs: 7 * 24 * 60 * 60 * 1000 }))
    pruned = pruning.pruned; pruneReason = pruning.reason
    const area = ownedArea(() => createRunArea(stateDirectory, input.runId)), cwd = options.cwd ?? stateDirectory
    const underlying = createGitRunner({ timeoutMs: options.timeoutMs, exec: options.gitExec })
    const version = await underlying.run({ cwd }, ["--version"]).catch(() => ({ code: -1, stdout: Buffer.alloc(0), stderr: "", argv: [] }))
    const runner: GitRunner = { ...underlying, run: (profile, args, io) => args.length === 1 && args[0] === "--version" ? Promise.resolve(version) : underlying.run(profile, args, io) }
    const floor = await checkGitFloor(runner, cwd)
    gitVersion = floor.version ?? null
    let fields: Omit<EvidenceIdentityFields, "patch">, patch: EvidencePatch, primary: string | null = null, staged: string | undefined, stagedManifest: CaptureManifest | undefined, stagedUnavailable: string | undefined
    let source: CaptureSuccess["source"] = "git-objects", gaps: string[] = [], disclosures: LocalDisclosure[] | undefined
    if (input.mode === "local" && !floor.ok && !input.committed_range) return refuse("git-unsupported", "git-unsupported", ["LOCAL snapshots require Git 2.36.0; the shared object-acquisition floor is 2.29.0."], { git_version: gitVersion, git_floor: GIT_FLOOR.join("."), local_git_floor: "2.36.0", pruned })
    const local = input.mode === "local" ? await location(runner, resolve(cwd, input.cwd ?? "."), area, !floor.ok) : null
    if (input.mode === "local" && !local) return refuse("repository-unavailable", "repository-unavailable", gaps, { git_version: gitVersion, pruned })
    const origin = input.mode === "local" ? { commonDir: local!.common } : await prSource(runner, cwd, area, input.owner, input.name)
    const store = floor.ok || input.mode === "local" ? await openEvidenceStore(area, runner, origin).catch(() => { throw new OperationFailure("evidence-store-unavailable", "repository-unavailable") }) : { gitDir: "", read: { cwd: area.root }, write: { cwd: area.root } }
    const capture = async (base: string, head: string, captureId?: string) => {
      const id = captureId ?? ownedArea(() => newCaptureId(area)), directory = ownedArea(() => captureDirectory(area, id))
      return captureTrees({ runner, profile: store.read, base, head, directory, captureId: id, ceilingBytes: EVIDENCE_CAPTURE_MAX_BYTES, ...(gitVersion === null ? {} : { gitVersion }), gaps })
    }
    if (input.mode === "local") {
      const snapshot = await captureLocalSnapshot({ repoRoot: local!.root, base: input.base, area, runner, store })
      if (!snapshot.ok) {
        const refusal = snapshot
        if (!input.committed_range || !["unmerged-index", "git-unsupported"].includes(refusal.reason)) return refuse(refusal.reason, refusal.reason === "unmerged-index" ? "local-state-unsupported" : refusal.reason, [refusal.detail ?? refusal.reason], {
          ...(refusal.paths ? { paths: refusal.paths } : {}), git_version: gitVersion, git_floor: GIT_FLOOR.join("."), local_git_floor: "2.36.0", pruned,
        })
        const readSha = async (args: string[]) => {
          const bytes = await runner.read(local!.profile, args).catch(() => { throw new OperationFailure("revision-unavailable", "history-unavailable") })
          const value = bytes.toString("utf8").trim()
          if (!/^[a-f0-9]{40}$/.test(value)) throw new OperationFailure("revision-unavailable", "history-unavailable")
          return value
        }
        const observed = await readSha(["rev-parse", "--verify", "HEAD"])
        const code = await resolveCodeHead(observed, gitCommitReader(async args => {
          const result = await runner.run(store.read, args)
          return { code: result.code, stdout: result.stdout.toString("utf8") }
        }))
        if (!code.ok) return refuse(code.reason, code.reason, [], { git_version: gitVersion, pruned })
        let base = input.base
        if (!base) {
          const remote = await runner.run(local!.profile, ["symbolic-ref", "refs/remotes/origin/HEAD"])
          if (remote.code === 0) base = remote.stdout.toString("utf8").trim()
          else for (const candidate of ["main", "master"]) {
            if ((await runner.run(local!.profile, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`])).code === 0) { base = candidate; break }
          }
        }
        if (!base) return refuse("history-unavailable", "history-unavailable", [], { git_version: gitVersion, pruned })
        const requested = await readSha(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]), tree = await readSha(["rev-parse", "--verify", `${observed}^{tree}`])
        const merge = await mergeBaseOutcome(runner, local!.profile, requested, code.code_head)
        gaps.push(`Staged, unstaged and untracked changes were not captured: ${refusal.reason}; only the committed range is available.`)
        const snapshotFields = { policy: "local-snapshot/1" as const, head: observed, index_tree: tree, worktree_tree: tree }
        fields = { schema: "evidence/1", mode: "local", owner: null, name: input.name, pr: null, observed_head: observed, code_head: code.code_head, requested_base: requested,
          merge_base: merge.ok ? merge.merge_base : null, merge_base_source: merge.ok ? "local" : null, local_snapshot: { ...snapshotFields, id: localSnapshotIdOf(snapshotFields) } }
        const result = merge.ok && floor.ok ? await capture(merge.merge_base, code.code_head) : null
        patch = result?.ok ? patchSummary(result.manifest) : { unavailable: !floor.ok ? "git-unsupported" : !merge.ok ? merge.reason : result && !result.ok ? result.reason : "capture-failed" }
        if (result?.ok) gaps = result.manifest.gaps
      } else {
        disclosures = snapshot.disclosures
        gaps.push(...disclosures.map(disclosure => `LOCAL snapshot disclosure: ${disclosure.kind}; paths: ${JSON.stringify(disclosure.paths ?? [])}${disclosure.paths_truncated ? ` (+${disclosure.paths_truncated} omitted)` : ""}.`))
        if (snapshot.views_differ) gaps.push("The staged and disk views differ; both captures must be reviewed or the omitted view disclosed.")
        fields = { schema: "evidence/1", mode: "local", owner: null, name: input.name, pr: null, observed_head: snapshot.observed_head, code_head: snapshot.code_head,
          requested_base: snapshot.requested_base, merge_base: snapshot.merge_base, merge_base_source: snapshot.merge_base_source, local_snapshot: snapshot.snapshot }
        const result = snapshot.base_tree === null ? null : await capture(snapshot.base_tree, snapshot.worktree_tree)
        patch = result?.ok ? patchSummary(result.manifest) : { unavailable: result && !result.ok ? result.reason : snapshot.patch_unavailable ?? "capture-failed" }
        if (result?.ok) gaps = result.manifest.gaps
        if (snapshot.views_differ && snapshot.base_tree !== null) {
          const candidate = sealEvidenceIdentity({ ...fields, patch } as EvidenceIdentityFields), previous = reusableIdentity(stateDirectory, area, candidate)
          if (previous.evidence_id !== candidate.evidence_id) staged = reusableStaged(area, previous, snapshot.base_tree, snapshot.index_tree)
          if (!staged) {
            staged = ownedArea(() => newCaptureId(area))
            const secondary = await capture(snapshot.base_tree, snapshot.index_tree, staged)
            if (secondary.ok) { staged = secondary.manifest.capture_id; gaps = [...new Set([...gaps, ...secondary.manifest.gaps])] }
            else {
              stagedUnavailable = secondary.reason
              const files = (secondary.files ?? []).map(file => ({ ...file, unavailable: secondary.reason }))
              stagedManifest = { policy: "canonical-patch/1", capture_id: staged, source: "git-objects", base: snapshot.base_tree, head: snapshot.index_tree,
                rename_detection: "not-applicable", files, sha256: createHash("sha256").update("").digest("hex"), bytes: 0, hunks: 0,
                reviewable_files: files.filter(file => file.excluded === undefined).length, gaps: [] }
              gaps.push(`The staged capture is unavailable: ${secondary.reason}.`)
            }
          }
        }
      }
    } else {
      if (!api) return refuse("api-unavailable", "repository-unavailable", [], { git_version: gitVersion, pruned })
      const acquired = await acquirePrObjects({ owner: input.owner, name: input.name, pr: input.pr, observed_head: input.head_sha, requested_base: input.base_sha, store, runner,
        source: { ...origin, fetchUrl: "fetchUrl" in origin ? origin.fetchUrl as string : null }, apiCommitReader: api.commitReader }, api)
      gaps = acquired.gaps
      if (!acquired.ok && "identity_unavailable" in acquired) return refuse(acquired.identity_unavailable, acquired.identity_unavailable, gaps, { git_version: gitVersion, pruned })
      fields = { schema: "evidence/1", mode: "pr", owner: input.owner, name: input.name, pr: input.pr, observed_head: input.head_sha, code_head: acquired.code_head!, requested_base: input.base_sha,
        merge_base: acquired.merge_base, merge_base_source: acquired.merge_base_source, local_snapshot: null }
      if (acquired.ok) {
        const result = acquired.merge_base === null ? null : await capture(acquired.merge_base, acquired.code_head)
        patch = result?.ok ? patchSummary(result.manifest) : { unavailable: result && !result.ok ? result.reason : acquired.patch_unavailable ?? "capture-failed" }
        if (result?.ok) gaps = result.manifest.gaps
      } else {
        source = "api-bracketed"
        const id = ownedArea(() => newCaptureId(area)), directory = ownedArea(() => captureDirectory(area, id))
        const result = await captureApiBracketed({ api, expected: { head: input.head_sha, base: input.base_sha }, directory, captureId: id, ceilingBytes: EVIDENCE_CAPTURE_MAX_BYTES, gaps })
        patch = result.ok ? patchSummary(result.manifest) : { unavailable: result.reason }
        if (result.ok) gaps = result.manifest.gaps
      }
    }
    if ("unavailable" in patch) gaps = [...new Set([...gaps, `Canonical patch unavailable: ${patch.unavailable}.`])]
    const identity = reusableIdentity(stateDirectory, area, sealEvidenceIdentity({ ...fields, patch } as EvidenceIdentityFields))
    primary = "id" in identity.patch ? identity.patch.id : null
    if (primary !== null && "id" in patch && primary !== patch.id) {
      gaps = [...new Set([...gaps, ...openCapture(ownedArea(() => captureDirectory(area, primary!))).manifest.gaps])]
      fs.rmSync(captureDirectory(area, patch.id), { recursive: true })
    }
    if (staged && !fs.existsSync(join(area.root, "captures", staged.slice(-32), "manifest.json"))) gaps.push("The staged capture is unavailable: capture-unavailable.")
    gaps = gaps.filter(gap => gap !== MERGE_BASE_UNAVAILABLE_GAP && gap !== MERGE_BASE_UNVERIFIED_GAP)
    if (identity.merge_base === null) gaps.push(MERGE_BASE_UNAVAILABLE_GAP)
    else if (isMergeBaseUniquenessUnverified(identity)) gaps.push(MERGE_BASE_UNVERIFIED_GAP)
    let context: FrozenContextSummary | null = null
    if (input.mode !== "local") {
      try {
        const frozen = await captureFrozenContext(area, identity.evidence_id, api?.context, runner.remainingMs())
        context = frozen.summary
        gaps = [...new Set([...gaps, ...frozenContextGaps(frozen.record)])]
      } catch { gaps.push("Frozen PR context unavailable: context-unavailable.") }
    }
    for (const id of [...(primary !== null ? [primary] : []), ...(staged ? [staged] : [])]) {
      if (id === staged && !fs.existsSync(join(area.root, "captures", id.slice(-32), "manifest.json"))) continue
      const directory = ownedArea(() => captureDirectory(area, id))
      try {
        const manifest = openCapture(directory).manifest
        if (canonicalEvidenceJson(manifest.gaps) !== canonicalEvidenceJson(gaps)) fs.writeFileSync(join(directory, "manifest.json"), JSON.stringify({ ...manifest, gaps }), { mode: 0o600 })
      } catch { throw new OperationFailure("capture-unavailable", "repository-unavailable") }
    }
    if (staged) {
      try { publishCaptureViews(area, identity, staged, stagedManifest && { ...stagedManifest, gaps }, stagedUnavailable) } catch (error) {
        if (error instanceof Error && error.message === "capture-view-invalid") throw new OperationFailure("capture-unavailable", "repository-unavailable")
        gaps.push("The staged capture is unavailable: capture-view-metadata-unavailable.")
        const original = stagedManifest ?? openCapture(captureDirectory(area, staged)).manifest
        publishCaptureViews(area, identity, staged, { ...original, files: [], gaps }, "capture-view-metadata-unavailable")
        if (primary) {
          const directory = captureDirectory(area, primary), manifest = openCapture(directory).manifest
          fs.writeFileSync(join(directory, "manifest.json"), JSON.stringify({ ...manifest, gaps }), { mode: 0o600 })
        }
      }
    }
    try { writeIdentityRecord(area, identity) } catch { throw new OperationFailure("identity-record-unavailable", "repository-unavailable") }
    remembered.set(key(stateDirectory, identity.evidence_id), area.root)
    return { ok: true, evidence_id: identity.evidence_id, evidence: identity, capture: primary, ...(staged ? { staged_capture: staged } : {}), source, context,
      totals: "id" in identity.patch ? { files: identity.patch.files, reviewable_files: identity.patch.reviewable_files, hunks: identity.patch.hunks, bytes: identity.patch.bytes } : { files: 0, reviewable_files: 0, hunks: 0, bytes: 0 },
      gaps, ...(disclosures ? { disclosures } : {}), store: source === "git-objects" ? store.gitDir : null, ...(source === "api-bracketed" || primary === null ? { workspace_hint: "unavailable" as const } : {}), git_version: gitVersion, pruned, ...(pruneReason ? { prune_reason: pruneReason } : {}) }
  } catch (error) {
    return refuse(error instanceof OperationFailure ? error.reason : "capture-failed", error instanceof OperationFailure ? error.unavailable : input.mode === "local" ? "local-state-unsupported" : "repository-unavailable",
      ["Evidence capture could not complete."], { git_version: gitVersion, pruned, ...(pruneReason ? { prune_reason: pruneReason } : {}) })
  }
}

export function captured(stateDirectory: string | undefined, id: string): ReturnType<typeof openCapture> | ReadFailure {
  if (!stateDirectory) return { ok: false, reason: "state-directory-unavailable" }
  const located = locateCapture(stateDirectory, id)
  if (!located.ok) return { ok: false, reason: `capture-${located.reason}` }
  try {
    const view = openCapture(located.directory)
    return view.manifest.capture_id === id ? view : { ok: false, reason: "capture-unavailable" }
  } catch { return { ok: false, reason: "capture-unavailable" } }
}

export function cursor(capture: string, request: string, position: Position): string {
  return Buffer.from(JSON.stringify({ v: EVIDENCE_CURSOR_VERSION, capture, request, ...position })).toString("base64url")
}

export function position(input: InventoryInput, request: string): Position | null {
  if (input.cursor === undefined) return { index: 0, offset: 0, part: 0 }
  try {
    if (/^[A-Za-z0-9_-]+$/.exec(input.cursor)?.[0] !== input.cursor || input.cursor.length > 2048) return null
    const value = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"))
    if (!value || Object.keys(value).some(key => !["v", "capture", "request", "index", "offset", "part", "old", "right", "kept"].includes(key))
      || value.v !== EVIDENCE_CURSOR_VERSION || value.capture !== input.capture || value.request !== request
      || [value.index, value.offset, value.part].some(n => !Number.isSafeInteger(n) || n < 0)) return null
    const lines = ["old", "right", "kept"].filter(key => Object.hasOwn(value, key))
    if (lines.length && (lines.length !== 3 || [value.old, value.right].some(n => !Number.isSafeInteger(n) || n < 0) || typeof value.kept !== "boolean")) return null
    return { index: value.index, offset: value.offset, part: value.part, ...(lines.length ? { old: value.old, right: value.right, kept: value.kept } : {}) }
  } catch { return null }
}

export function inventoryEvidence(input: InventoryInput, options: EvidenceOptions): InventorySuccess | ReadFailure {
  const view = captured(options.stateDirectory, input.capture)
  if ("ok" in view) return view
  const request = digest({ op: "inventory" }), start = position(input, request)
  if (!start || start.offset || start.part || start.old !== undefined || start.index > view.manifest.files.length) return { ok: false, reason: "invalid-cursor" }
  const result: InventorySuccess = { ok: true, capture: input.capture, source: view.manifest.source, complete: false, files: [], totals: totals(view.manifest), gaps: view.manifest.gaps }
  let index = start.index
  for (; index < view.manifest.files.length; index++) {
    const { path, old_path, status, kind, hunks, additions, deletions, excluded, unavailable } = view.manifest.files[index]
    const item = { path, ...(old_path === undefined ? {} : { old_path }), status, kind, hunks: hunks.length, additions, deletions, ...recordMetadata(view.manifest.files[index]), ...(excluded === undefined ? {} : { excluded }), ...(unavailable === undefined ? {} : { unavailable }) }
    result.files.push(item)
    if (size({ ...result, next: cursor(input.capture, request, { index: index + 1, offset: 0, part: 0 }), api_calls: 0 }) > EVIDENCE_RESPONSE_MAX_BYTES) { result.files.pop(); break }
  }
  result.complete = index === view.manifest.files.length
  if (!result.complete) result.next = cursor(input.capture, request, { index, offset: 0, part: 0 })
  return size({ ...result, api_calls: 0 }) > EVIDENCE_RESPONSE_MAX_BYTES || !result.complete && !result.files.length ? { ok: false, reason: "inventory-item-exceeds-limit" } : result
}

type EvidenceSpan = { offset: number; length: number }
type EvidenceLine = { start: number; end: number; prefix: string; text?: string; unavailable?: string }

function recordMetadata(file: CaptureManifest["files"][number]): Item {
  return { old_mode: file.old_mode ?? null, new_mode: file.new_mode ?? null, old_oid: file.old_oid ?? null, new_oid: file.new_oid ?? null,
    ...(file.old_mode === undefined || file.new_mode === undefined ? { modes: "unavailable" } : {}), ...(file.similarity === undefined ? {} : { similarity: file.similarity }) }
}

function* captureLines(view: ReturnType<typeof openCapture>, span: EvidenceSpan, offset: number): Generator<EvidenceLine> {
  let start = offset, length = 0, prefix = ""
  let chunks: Buffer[] = []
  while (offset < span.length) {
    const bytes = view.read({ offset: span.offset + offset, length: Math.min(4096, span.length - offset) })
    let at = 0
    while (at < bytes.length) {
      const newline = bytes.indexOf(10, at), end = newline < 0 ? bytes.length : newline + 1, chunk = bytes.subarray(at, end)
      if (!length) prefix = String.fromCharCode(chunk[0])
      length += chunk.length
      if (length <= EVIDENCE_RESPONSE_MAX_BYTES) chunks.push(chunk)
      else chunks = []
      offset += chunk.length; at = end
      if (newline >= 0 || offset === span.length) {
        let text: string | undefined, unavailable: string | undefined
        if (length > EVIDENCE_RESPONSE_MAX_BYTES) unavailable = "line-exceeds-limit"
        else try { text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)) } catch { unavailable = "non-utf8-content" }
        yield { start, end: offset, prefix, ...(text === undefined ? { unavailable } : { text }) }
        start = offset; length = 0; prefix = ""; chunks = []
      }
    }
  }
}

export const EVIDENCE_LAYOUT_MAX_BYTES = 128 * 1024 * 1024
export const EVIDENCE_LAYOUT_MAX_REQUESTS = 128
export const EVIDENCE_LAYOUT_CACHE_BYTES = 16 * 1024 * 1024
export const EVIDENCE_LAYOUT_DISK_MAX_BYTES = 256 * 1024 * 1024
type LayoutIssue = { coordinate: string; path?: string; hunk?: number; unavailable?: string; error?: string }
type Layout = { starts: Position[]; issues: LayoutIssue[]; pages: number; directory: string; file: string; spans: { offset: number; length: number; sha256: string }[]; data?: EvidenceSuccess[] }
type Row = { item: Item } | { error: CoordinateIssue }
const layouts = new Map<string, { stamp: string; layout: Layout; bytes: number; touched: number }>()
const manifestDigests = new WeakMap<CaptureManifest, string>()
let layoutCacheBytes = 0

/** Frozen file stamps gate each read; layout and ledger failures reject before delivery, with no override. */
export function readEvidence(input: EvidenceInput, options: EvidenceOptions): EvidenceSuccess | ReadFailure {
  try {
    if (input.page !== undefined && input.cursor !== undefined) return { ok: false, reason: "invalid-arguments" }
    if (input.page !== undefined && (!Number.isSafeInteger(input.page) || input.page < 1)) return { ok: false, reason: "invalid-input:page" }
    if (input.unit !== undefined && !validUnit(input.unit)) return { ok: false, reason: "invalid-input:unit" }
    let layout = evidenceLayout(input, options)
    if ("ok" in layout) return layout
    const request = digest({ coordinates: input.coordinates, resolve_only: input.resolve_only === true })
    const start = position(input, request)
    const page = input.cursor === undefined ? input.page ?? 1 : start && layout.starts.findIndex(value => canonicalEvidenceJson(value) === canonicalEvidenceJson(start)) + 1
    if (!page) return { ok: false, reason: "invalid-cursor" }
    if (page > layout.pages) return { ok: false, reason: "page-out-of-range", pages: layout.pages }
    let result: EvidenceSuccess
    try { result = layout.data ? structuredClone(layout.data[page - 1]) : layoutPage(layout, page) } catch {
      layout = loadEvidenceLayout(input, options, true)
      if ("ok" in layout) return layout
      result = structuredClone(layout.data![page - 1])
    }
    if (!input.resolve_only) {
      const delivery = recordDelivery(input, page, layout.pages, options)
      if ("ok" in delivery) return delivery
      Object.assign(result, delivery)
    }
    return result
  } catch { return { ok: false, reason: "capture-unavailable" } }
}

/** Layouts are evictable derivatives; immutable descriptors pin page reads, and misses recompute the same bounded layout. */
export function evidenceLayout(input: EvidenceInput, options: EvidenceOptions): Layout | ReadFailure {
  return loadEvidenceLayout(input, options, false)
}

function loadEvidenceLayout(input: EvidenceInput, options: EvidenceOptions, rebuild: boolean): Layout | ReadFailure {
  const opened = captured(options.stateDirectory, input.capture)
  if ("ok" in opened) return opened
  const view = opened
  const location = locateCapture(options.stateDirectory!, input.capture)
  if (!location.ok) return { ok: false, reason: `capture-${location.reason}` }
  const request = digest({ coordinates: input.coordinates, resolve_only: input.resolve_only === true })
  const root = join(location.area.root, "layouts"), file = join(root, `${digest({ capture: input.capture, request })}.bin`), directory = root
  let stamp = manifestDigests.get(view.manifest)
  if (stamp === undefined) { stamp = digest({ ...view.manifest, gaps: [] }); manifestDigests.set(view.manifest, stamp) }
  const cached = layouts.get(file)
  if (!input.resolve_only && !rebuild && cached?.stamp === stamp && fs.existsSync(file)) {
    layouts.delete(file); cached.touched = layoutTick(); layouts.set(file, cached); return cached.layout
  }
  try {
    if (!input.resolve_only && !rebuild && fs.existsSync(file)) {
      try {
        const saved = diskLayout(file, stamp)
        rememberLayout(file, stamp, saved); touchLayout(file); return saved
      } catch { discardLayout(file) }
    }
    const issues: LayoutIssue[] = []
    const envelope = { ok: true, capture: input.capture, complete: false, next: cursor(input.capture, request, { index: Number.MAX_SAFE_INTEGER, offset: 0, part: 0 }), items: [], errors: [], bytes: Number.MAX_SAFE_INTEGER, page: Number.MAX_SAFE_INTEGER, pages: Number.MAX_SAFE_INTEGER, receipt: "0".repeat(24), api_calls: 0 }
    const rowBudget = EVIDENCE_RESPONSE_MAX_BYTES - size(envelope) - 1
    function* rows(): Generator<Row> {
      for (const [index, resolved] of resolveCoordinates(view, input.coordinates).entries()) {
        const coordinate = input.coordinates[index]
        if (!resolved.ok) {
          const hints: Partial<Record<typeof resolved.error, string>> = { malformed: "path#n | path#a-b | path#* | path#n:L<a>-<b> | path#n:R<a>-<b> | #*; split at last #; positive safe decimals, no leading zeros",
            "reversed-range": "range start <= end", "out-of-range": "captured hunk ordinals and intersecting nonempty side ranges from evidence resolve_only:true",
            "unknown-path": "captured new path from inventory" }
          const expected = hints[resolved.error]
          issues.push({ coordinate, ...(resolved.path === undefined ? {} : { path: resolved.path }), ...(resolved.error === "unavailable" ? { unavailable: resolved.reason ?? "unavailable" } : { error: resolved.error }) })
          yield { error: { coordinate, error: resolved.error, ...(resolved.reason === undefined ? {} : { reason: resolved.reason }), ...(expected ? { expected } : {}) } }; continue
        }
        for (const { file, hunks, slice } of resolved.files) {
          const whole = coordinate.slice(coordinate.lastIndexOf("#") + 1) === "*"
          const metadata = { coordinate, path: file.path, ...(file.old_path === undefined ? {} : { old_path: file.old_path }), status: file.status, kind: file.kind,
            ...(whole ? recordMetadata(file) : file.old_mode === undefined || file.new_mode === undefined ? { modes: "unavailable" } : file.old_mode !== file.new_mode ? { old_mode: file.old_mode, new_mode: file.new_mode } : {}) }
          if (!hunks.length || file.unavailable !== undefined) {
            if (file.unavailable) issues.push({ coordinate, path: file.path, unavailable: file.unavailable })
            yield { item: { ...metadata, ...(file.unavailable === undefined ? {} : { unavailable: file.unavailable }) } }; continue
          }
          for (const hunk of hunks) {
            const item = { ...metadata, hunk: hunk.n, old_start: hunk.old_start, old_count: hunk.old_count, new_start: hunk.new_start, new_count: hunk.new_count, ...(slice ? { slice } : {}) }
            const span = file.hunk_spans[hunk.n - 1], first = captureLines(view, span, 0).next().value as EvidenceLine | undefined
            const header = first?.text?.replace(/\n$/, "")
            if (header === undefined || size({ item: { ...item, header } }) > rowBudget) {
              const unavailable = first?.unavailable ?? "line-exceeds-limit"
              issues.push({ coordinate, path: file.path, hunk: hunk.n, unavailable }); yield { item: { ...item, unavailable } }; continue
            }
            if (input.resolve_only) { yield { item: { ...item, header } }; continue }
            const textBudget = rowBudget - size({ item: { ...item, header, part: Number.MAX_SAFE_INTEGER, text: "" } })
            let old = hunk.old_start, right = hunk.new_start, kept = false, text = "", textBytes = 0, part = 0
            for (const line of captureLines(view, span, 0)) {
              const marker = line.text?.startsWith("\\ No newline at end of file") === true
              const onSide = slice && (line.prefix === " " || line.prefix === (slice.side === "L" ? "-" : "+"))
              const number = slice?.side === "L" ? old : right
              const selected: boolean = !slice || (marker ? kept : !!onSide && number >= slice.start && number <= slice.end)
              const fragment = !selected ? "" : line.text === undefined ? undefined : !slice || marker ? line.text : sliceHunk(line.text, { old_start: old, new_start: right }, slice.side, slice.start, slice.end)
              if (line.prefix === " " || line.prefix === "-") old++
              if (line.prefix === " " || line.prefix === "+") right++
              if (!marker) kept = selected
              if (!selected) continue
              const fragmentBytes = fragment === undefined ? 0 : size(fragment) - 2
              const unavailable = fragment === undefined ? line.unavailable ?? "line-exceeds-limit" : fragmentBytes > textBudget ? "line-exceeds-limit" : undefined
              if (unavailable) {
                if (text) { yield { item: { ...item, header, part: part++, text } }; text = ""; textBytes = 0 }
                issues.push({ coordinate, path: file.path, hunk: hunk.n, unavailable }); yield { item: { ...item, header, part: part++, unavailable } }; continue
              }
              if (textBytes + fragmentBytes > textBudget) { yield { item: { ...item, header, part: part++, text } }; text = ""; textBytes = 0 }
              text += fragment!; textBytes += fragmentBytes
            }
            if (text || !part) yield { item: { ...item, header, ...(part ? { part } : {}), text } }
          }
        }
      }
    }
    let byteCount = 0
    function* boundedRows() { for (const row of rows()) { byteCount += size(row); if (byteCount > EVIDENCE_LAYOUT_MAX_BYTES) throw new Error("evidence-layout-limit"); yield row } }
    const pages = indexedPages(boundedRows(), size(envelope)), starts = pages.map((_, index) => ({ index, offset: 0, part: 0 }))
    const data: EvidenceSuccess[] = [], encoded: Buffer[] = [], spans: Layout["spans"] = []
    let offset = 0
      for (const [index, rows] of pages.entries()) {
        const items = rows.flatMap(row => "item" in row ? [row.item] : []), errors = rows.flatMap(row => "error" in row ? [row.error] : [])
        const complete = index + 1 === pages.length
        const result: EvidenceSuccess = { ok: true, capture: input.capture, complete, ...(!complete ? { next: cursor(input.capture, request, starts[index + 1]) } : {}), items, errors,
          bytes: items.reduce((count, item) => count + Buffer.byteLength(item.text ?? ""), 0), page: index + 1, pages: pages.length }
        const bytes = Buffer.from(JSON.stringify(result))
        spans.push({ offset, length: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }); offset += bytes.length
        data.push(result); encoded.push(bytes)
      }
    const layout: Layout = { starts, issues: [...new Map(issues.map(issue => [JSON.stringify(issue), issue])).values()], pages: pages.length, directory, file, spans }
    const metadata = Buffer.from(JSON.stringify({ ...layout, stamp })), total = offset + metadata.length + 8
    if (total > EVIDENCE_LAYOUT_MAX_BYTES) return { ok: false, reason: "evidence-layout-limit" }
    if (!input.resolve_only) {
      try {
        fs.mkdirSync(root, { recursive: true, mode: 0o700 })
        for (const suffix of fs.readdirSync(join(location.area.root, "captures"))) {
          if (!/^[a-f0-9]{32}$/.test(suffix)) continue
          const legacy = join(location.area.root, "captures", suffix, "layouts")
          if (fs.existsSync(legacy)) fs.rmSync(legacy, { recursive: true })
        }
        if (rebuild) discardLayout(file)
        trimLayouts(root, total)
        const staging = join(root, `pending-${randomUUID()}`), fd = fs.openSync(staging, "wx", 0o600)
        try {
          try {
            for (const bytes of encoded) writeAll(fd, bytes)
            writeAll(fd, metadata)
            const footer = Buffer.alloc(8); footer.writeBigUInt64BE(BigInt(metadata.length)); writeAll(fd, footer)
          } finally { fs.closeSync(fd) }
          try { fs.linkSync(staging, file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
        } finally { fs.rmSync(staging, { force: true }) }
        touchLayout(file)
        trimLayouts(root, 0, file)
        rememberLayout(file, stamp, { ...layout, data })
      } catch {}
    }
    return { ...layout, data }
  } catch (error) { return { ok: false, reason: error instanceof Error && error.message === "evidence-layout-limit" ? "evidence-layout-limit" : "capture-unavailable" } }
}

function exactRead(fd: number, offset: number, length: number): Buffer {
  const bytes = Buffer.alloc(length)
  let read = 0
  while (read < length) { const next = fs.readSync(fd, bytes, read, length - read, offset + read); if (!next) throw new Error("layout-unavailable"); read += next }
  return bytes
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0
  while (offset < bytes.length) { const written = fs.writeSync(fd, bytes, offset, bytes.length - offset); if (!written) throw new Error("layout-unavailable"); offset += written }
}

function diskLayout(file: string, stamp: string): Layout {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size < 8 || stat.size > EVIDENCE_LAYOUT_MAX_BYTES) throw new Error("layout-unavailable")
    const length = Number(exactRead(fd, stat.size - 8, 8).readBigUInt64BE())
    if (!Number.isSafeInteger(length) || length < 1 || length > stat.size - 8) throw new Error("layout-unavailable")
    const saved = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(exactRead(fd, stat.size - 8 - length, length))) as Layout & { stamp: string }
    if (saved.stamp !== stamp || !Array.isArray(saved.spans) || !Array.isArray(saved.starts) || saved.spans.length !== saved.pages || saved.starts.length !== saved.pages
      || saved.spans.some(span => !Number.isSafeInteger(span.offset) || !Number.isSafeInteger(span.length) || span.offset < 0 || span.length < 0 || span.length > EVIDENCE_RESPONSE_MAX_BYTES || span.offset + span.length > stat.size - length - 8)) throw new Error("layout-unavailable")
    return { ...saved, file }
  } finally { fs.closeSync(fd) }
}

function layoutPage(layout: Layout, page: number): EvidenceSuccess {
  const fd = fs.openSync(layout.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const span = layout.spans[page - 1], bytes = exactRead(fd, span.offset, span.length)
    if (createHash("sha256").update(bytes).digest("hex") !== span.sha256) throw new Error("layout-unavailable")
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as EvidenceSuccess
  } finally { fs.closeSync(fd) }
}

let lastLayoutTouch = 0
function layoutTick(): number {
  lastLayoutTouch = Math.max(Date.now(), lastLayoutTouch + 0.01)
  return lastLayoutTouch
}
function touchLayout(file: string, touched = layoutTick()): void {
  try { const now = Math.max(touched, fs.lstatSync(file).mtimeMs); lastLayoutTouch = Math.max(lastLayoutTouch, now); fs.utimesSync(file, now / 1000, now / 1000) } catch {}
}

function discardLayout(file: string): void {
  const cached = layouts.get(file)
  if (cached) { layoutCacheBytes -= cached.bytes; layouts.delete(file) }
  const temporary = `${file}.evicted-${randomUUID()}`
  try { fs.renameSync(file, temporary); fs.unlinkSync(temporary) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

function trimLayouts(root: string, incoming: number, keep?: string): void {
  const entries = fs.readdirSync(root).filter(name => /^[a-f0-9]{64}\.bin$/.test(name)).flatMap(name => {
    const file = join(root, name)
    try { const stat = fs.lstatSync(file); return [{ file, size: stat.size, touched: Math.max(stat.mtimeMs, layouts.get(file)?.touched ?? 0) }] } catch { return [] }
  }).sort((a, b) => a.touched - b.touched || a.file.localeCompare(b.file))
  let bytes = entries.reduce((total, entry) => total + entry.size, 0), count = entries.length
  for (const entry of entries) {
    if (count + (incoming ? 1 : 0) <= EVIDENCE_LAYOUT_MAX_REQUESTS && bytes + incoming <= EVIDENCE_LAYOUT_DISK_MAX_BYTES) break
    if (entry.file !== keep) {
      discardLayout(entry.file); count--; bytes -= entry.size
      }
  }
}

function rememberLayout(key: string, stamp: string, layout: Layout): void {
  if (layouts.has(key)) { layoutCacheBytes -= layouts.get(key)!.bytes; layouts.delete(key) }
  let bytes = size(layout)
  if (bytes > EVIDENCE_LAYOUT_CACHE_BYTES && layout.data) { const { data, ...metadata } = layout; layout = metadata; bytes = size(layout) }
  while (layouts.size && (layoutCacheBytes + bytes > EVIDENCE_LAYOUT_CACHE_BYTES || layouts.size >= 64)) {
    const oldest = layouts.keys().next().value!
    touchLayout(oldest, layouts.get(oldest)!.touched)
    layoutCacheBytes -= layouts.get(oldest)!.bytes; layouts.delete(oldest)
  }
  if (bytes <= EVIDENCE_LAYOUT_CACHE_BYTES) { layouts.set(key, { stamp, layout, bytes, touched: layoutTick() }); layoutCacheBytes += bytes }
}
