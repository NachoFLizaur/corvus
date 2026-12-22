import { createHash } from "node:crypto"
import fs from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { TextDecoder } from "node:util"
import { gitCommitReader, isReviewStatePath, resolveCodeHead } from "./review-code-head"
import { localSnapshotIdOf, type IdentityUnavailableReason, type LocalSnapshot, type PatchUnavailableReason } from "./review-evidence-identity"
import { parseIndex, type IndexEntryInfo } from "./review-git-index"
import { checkGitFloor, mergeBaseOutcome, type GitProfile, type GitRunner } from "./review-git"
import { initEvidenceStore, type EvidenceStore, type RunArea } from "./review-run-area"

export type LocalDisclosure = { kind: string; paths?: string[]; paths_truncated?: number; detail?: string }
export const LOCAL_FILE_MAX_BYTES = 64 * 1024 * 1024
export const LOCAL_READ_CHUNK_BYTES = 1024 * 1024
export const LOCAL_DISCLOSURE_MAX_KINDS = 16
export const LOCAL_DISCLOSURE_MAX_PATHS = 32
export const LOCAL_DISCLOSURE_MAX_PATH_LENGTH = 1024
const UNVERIFIED_DISCLOSURES = new Set(["filter-unverified", "special-file", "case-or-normalization-mismatch", "symlinked-parent", "nested-repository-or-submodule", "file-too-large"])
export type LocalCaptureResult =
  | { ok: true; snapshot: LocalSnapshot; observed_head: string; code_head: string; requested_base: string
      merge_base: string | null; merge_base_source: "local" | null; patch_unavailable?: PatchUnavailableReason
      branch: string | null; default_branch: string; ahead: number | null
      index_tree: string; worktree_tree: string; head_tree: string; base_tree: string | null; views_differ: boolean; dirty: boolean
      untracked: number; store: EvidenceStore; disclosures: LocalDisclosure[]; in_place_eligible: boolean }
  | { ok: false; reason: IdentityUnavailableReason | "unmerged-index"; paths?: string[]; detail?: string }

type Entry = Pick<IndexEntryInfo, "path" | "mode" | "oid"> & Partial<IndexEntryInfo>
type Frozen = { kind: "file" | "symlink"; bytes: Buffer; executable: boolean; raw?: string; tooLarge?: boolean } | { kind: "directory" } | { kind: "special" } | { kind: "absent" }
// Git 2.35.1 and older treat core.fsmonitor=false as a hook pathname.
const LOCAL_GIT_FLOOR: readonly [number, number, number] = [2, 36, 0]
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
const sha = (value: Buffer | string) => {
  const text = value.toString().trim()
  if (!/^[a-f0-9]{40}$/.test(text)) throw new SnapshotFailure("objects-unavailable")
  return text
}
class SnapshotFailure extends Error {
  constructor(readonly reason: IdentityUnavailableReason, readonly detail?: string, readonly paths?: string[]) { super(detail ?? reason) }
}

function statKey(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")
}

function frozen(path: string, checkTime: () => void = () => {}, spool?: string): Frozen {
  let observed = false
  for (let attempt = 0; attempt < 3; attempt++) {
    checkTime()
    try {
      const before = fs.lstatSync(path, { bigint: true }), key = statKey(before)
      observed = true
      if (before.isDirectory()) return { kind: "directory" }
      if (before.isSymbolicLink()) {
        const bytes = fs.readlinkSync(path, { encoding: "buffer" })
        if (statKey(fs.lstatSync(path, { bigint: true })) === key) return { kind: "symlink", bytes, executable: false }
        continue
      }
      if (!before.isFile()) return { kind: "special" }
      const tooLarge = before.size > BigInt(LOCAL_FILE_MAX_BYTES)
      if (tooLarge && spool === undefined) throw new SnapshotFailure("local-state-unsupported", "file-too-large", [path])
      const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      try {
        if (statKey(fs.fstatSync(fd, { bigint: true })) !== key) continue
        const bytes = spool === undefined ? Buffer.alloc(Number(before.size)) : Buffer.alloc(0)
        const buffer = Buffer.alloc(LOCAL_READ_CHUNK_BYTES), hash = createHash("sha1").update(`blob ${before.size}\0`)
        const output = spool !== undefined && !tooLarge ? fs.openSync(spool, "w", 0o600) : undefined
        let length: number, read = 0
        try {
          while (true) {
            checkTime()
            length = fs.readSync(fd, buffer, 0, buffer.length, null)
            checkTime()
            if (!length) break
            read += length
            if (BigInt(read) > before.size) break
            const chunk = buffer.subarray(0, length)
            hash.update(chunk)
            if (spool === undefined) chunk.copy(bytes, read - length)
            if (output !== undefined) {
              let written = 0
              while (written < length) written += fs.writeSync(output, chunk, written, length - written)
            }
          }
        } finally { if (output !== undefined) fs.closeSync(output) }
        if (statKey(fs.fstatSync(fd, { bigint: true })) === key && statKey(fs.lstatSync(path, { bigint: true })) === key) {
          if (BigInt(read) !== before.size) continue
          return { kind: "file", bytes, raw: hash.digest("hex"), tooLarge, executable: !!(before.mode & 0o100n) }
        }
      } finally { fs.closeSync(fd) }
    } catch (error) {
      if (missing(error)) {
        if (!observed) return { kind: "absent" }
      } else if (!["ELOOP", "EAGAIN"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
  }
  throw new SnapshotFailure("local-state-unsupported", "concurrent-modification", [path])
}

function regularBytes(path: string, optional = false, checkTime?: () => void): Buffer | null {
  const value = frozen(path, checkTime)
  if (value.kind === "absent" && optional) return null
  if (value.kind !== "file") throw new SnapshotFailure("local-state-unsupported", "unsupported-administration-file")
  return value.bytes
}

function ignoreFileBytes(path: string, checkTime: () => void): Buffer | null {
  const value = frozen(path, checkTime)
  if (value.kind === "absent") return null
  if (value.kind === "file") return value.bytes
  if (value.kind !== "symlink") throw new SnapshotFailure("local-state-unsupported", "unsupported-administration-file")
  let target: string
  try { target = fs.realpathSync(path) } catch { throw new SnapshotFailure("local-state-unsupported", "unsupported-administration-file") }
  return regularBytes(target, false, checkTime)
}

function directories(root: string, checkTime?: () => void): { admin: string; common: string } {
  const dotGit = join(root, ".git"), stat = fs.lstatSync(dotGit)
  let admin: string
  if (stat.isDirectory()) admin = fs.realpathSync(dotGit)
  else {
    const value = regularBytes(dotGit, false, checkTime)!.toString("utf8").trimEnd(), match = /^gitdir: (.+)$/.exec(value)
    if (!match) throw new SnapshotFailure("repository-unavailable")
    admin = fs.realpathSync(resolve(root, match[1]))
  }
  const pointer = regularBytes(join(admin, "commondir"), true, checkTime)
  const common = pointer === null ? admin : fs.realpathSync(resolve(admin, pointer.toString("utf8").trimEnd()))
  return { admin, common }
}

function treeEntries(bytes: Buffer, prefix = ""): Entry[] {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\0").filter(Boolean).map(record => {
    const tab = record.indexOf("\t"), match = /^(\d{6}) (?:blob|tree|commit) ([a-f0-9]{40})$/.exec(record.slice(0, tab))
    if (tab < 0 || !match) throw new SnapshotFailure("objects-unavailable")
    const path = prefix + record.slice(tab + 1)
    if (!path || path.startsWith("/") || path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) throw new SnapshotFailure("local-state-unsupported", "unsupported-path")
    return { path, mode: parseInt(match[1], 8), oid: match[2] }
  })
}

async function writeIndex(runner: GitRunner, store: EvidenceStore, path: string, entries: Entry[]): Promise<void> {
  const input = Buffer.from(entries.map(entry => `${entry.mode.toString(8)} ${entry.oid}\t${entry.path}\0`).join(""))
  await runner.read({ ...store.write, indexFile: path }, ["update-index", "-z", "--index-info"], { input })
}

async function writeTree(runner: GitRunner, store: EvidenceStore, path: string, entries: Entry[]): Promise<string> {
  await writeIndex(runner, store, path, entries)
  return sha(await runner.read({ ...store.write, indexFile: path }, ["write-tree", "--missing-ok"]))
}

async function filteredCommitTree(runner: GitRunner, store: EvidenceStore, commit: string, index: string): Promise<string> {
  const entries = treeEntries(await runner.read(store.read, ["ls-tree", "-r", "-z", commit])).filter(entry => !isReviewStatePath(entry.path))
  return writeTree(runner, store, index, entries)
}

async function effectiveConfig(runner: GitRunner, profile: GitProfile, key: string, type?: "path" | "bool"): Promise<string | null> {
  let value: string | null = null
  const home = process.env.HOME && isAbsolute(process.env.HOME) ? process.env.HOME : homedir()
  const xdg = process.env.XDG_CONFIG_HOME && isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : join(home, ".config")
  for (const file of [join(xdg, "git", "config"), join(home, ".gitconfig")]) {
    try { if (!fs.statSync(file).isFile()) continue } catch (error) { if (missing(error)) continue; throw error }
    const result = await runner.run(profile, ["config", "--includes", "--file", file, ...(type ? [`--type=${type}`] : []), "--get", key])
    if (result.code === 0) value = result.stdout.toString("utf8").trimEnd()
    else if (result.code !== 1) throw new SnapshotFailure("local-state-unsupported", "configuration-unavailable")
  }
  const local = await runner.run(profile, ["config", "--includes", ...(type ? [`--type=${type}`] : []), "--get", key])
  if (local.code === 0) value = local.stdout.toString("utf8").trimEnd()
  else if (local.code !== 1) throw new SnapshotFailure("local-state-unsupported", "configuration-unavailable")
  return value
}

async function baseBranch(runner: GitRunner, profile: GitProfile): Promise<{ name: string; ref: string }> {
  const remote = await runner.run(profile, ["symbolic-ref", "refs/remotes/origin/HEAD"])
  if (remote.code === 0) {
    const ref = remote.stdout.toString("utf8").trimEnd()
    if (!/^refs\/remotes\/origin\/[^\x00-\x20\x7f]+$/.test(ref)) throw new SnapshotFailure("repository-unavailable")
    return { name: ref.slice("refs/remotes/origin/".length), ref }
  }
  for (const name of ["main", "master"]) {
    if ((await runner.run(profile, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`])).code === 0) return { name, ref: `refs/heads/${name}` }
  }
  throw new SnapshotFailure("repository-unavailable", "no-default-branch")
}

async function baseDisplayName(runner: GitRunner, profile: GitProfile, fallback: string): Promise<string> {
  const result = await runner.run(profile, ["for-each-ref", "--format=%(refname)%00%(symref)", "refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"])
  if (result.code !== 0) return fallback
  const refs = new Map(result.stdout.toString("utf8").trimEnd().split("\n").filter(Boolean).map(line => {
    const [name, target] = line.split("\0")
    return [name, target] as const
  }))
  const remote = refs.get("refs/remotes/origin/HEAD")
  if (remote && /^refs\/remotes\/origin\/[^\x00-\x20\x7f]+$/.test(remote)) return remote.slice("refs/remotes/origin/".length)
  for (const name of ["main", "master"]) if (refs.has(`refs/heads/${name}`)) return name
  return fallback
}

function scratchDirectory(area: RunArea): string {
  const stat = fs.lstatSync(area.root)
  if (!stat.isDirectory() || fs.realpathSync(area.root) !== area.root || (stat.mode & 0o022)
    || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new SnapshotFailure("local-state-unsupported", "not-owned")
  return fs.mkdtempSync(join(area.root, "local-"))
}

function scratchStore(store: EvidenceStore, directory: string): EvidenceStore {
  const gitDir = join(directory, "git")
  for (const path of [gitDir, join(gitDir, "objects"), join(gitDir, "refs"), join(gitDir, "info")]) fs.mkdirSync(path, { mode: 0o700 })
  fs.writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 })
  fs.writeFileSync(join(gitDir, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = true\n", { mode: 0o600 })
  return {
    gitDir,
    read: { ...store.read, cwd: gitDir, gitDir, objectDirectory: store.read.objectDirectory ?? join(store.gitDir, "objects") },
    write: { ...store.write, cwd: gitDir, gitDir },
  }
}

function submoduleHead(root: string, checkTime: () => void): string | null {
  try {
    const { admin, common } = directories(root, checkTime)
    let ref = regularBytes(join(admin, "HEAD"), false, checkTime)!.toString("utf8").trim()
    const seen = new Set<string>()
    for (let depth = 0; depth < 8; depth++) {
      checkTime()
      if (/^[a-f0-9]{40}$/.test(ref)) return ref
      if (!/^ref: refs\/(?:[^\x00-\x20~^:?*\[\\]+)$/.test(ref)) return null
      const name = ref.slice(5)
      if (name.split("/").some(part => part === "." || part === ".." || !part) || seen.has(name)) return null
      seen.add(name)
      const loose = regularBytes(join(common, name), true, checkTime)
      if (loose !== null) { ref = loose.toString("utf8").trim(); continue }
      const packed = regularBytes(join(common, "packed-refs"), true, checkTime)?.toString("utf8").split("\n") ?? []
      const found = packed.find(line => line.slice(41) === name && /^[a-f0-9]{40} /.test(line))
      return found?.slice(0, 40) ?? null
    }
  } catch (error) {
    if (error instanceof SnapshotFailure && error.detail === "listing-deadline") throw error
  }
  return null
}

function exactPath(root: string, path: string, list: (directory: string) => ReadonlySet<string>): "case-or-normalization-mismatch" | "symlinked-parent" | null {
  let parent = root
  for (const component of path.split("/")) {
    let names: ReadonlySet<string>
    try { names = list(parent) } catch (error) { if (missing(error)) return null; throw error }
    if (!names.has(component)) {
      if ([...names].some(name => name.normalize("NFC").toLowerCase() === component.normalize("NFC").toLowerCase())) return "case-or-normalization-mismatch"
      return null
    }
    parent = join(parent, component)
    try { if (fs.lstatSync(parent).isSymbolicLink() && parent !== join(root, path)) return "symlinked-parent" } catch (error) { if (!missing(error)) throw error }
  }
  return null
}

/** Index classification and lstat/open identity precede reads; 1 MiB chunks check the deadline and spool at most 64 MiB per file.
 * Larger files are hash-verified against the index or disclosed as unverified; races fail after three attempts, without bypass.
 * Directory identities gate capture-local listing reuse; drift refuses capture, unverified content stays dirty and scratch is removed. */
export async function captureLocalSnapshot(input: { repoRoot: string; base?: string; area: RunArea; runner: GitRunner; store?: EvidenceStore }): Promise<LocalCaptureResult> {
  const { area, runner } = input
  const listingTime = () => { if (runner.remainingMs() <= 0) throw new SnapshotFailure("local-state-unsupported", "listing-deadline") }
  const regular = (path: string, optional = false) => regularBytes(path, optional, listingTime)
  const listings = new Map<string, { key: string; names: Set<string> }>()
  const list = (path: string): ReadonlySet<string> => {
    listingTime()
    const stat = fs.lstatSync(path, { bigint: true }), key = statKey(stat), previous = listings.get(path)
    const changed = () => { throw new SnapshotFailure("local-state-unsupported", "concurrent-modification", [relative(root, path) || "."]) }
    if (!stat.isDirectory()) changed()
    if (previous) { if (previous.key !== key) changed(); return previous.names }
    const names = new Set(fs.readdirSync(path))
    if (statKey(fs.lstatSync(path, { bigint: true })) !== key) changed()
    listings.set(path, { key, names })
    return names
  }
  let root = input.repoRoot, scratch: string | undefined
  try {
    root = fs.realpathSync(root)
    const { admin, common } = directories(root, listingTime), indexBytes = regular(join(admin, "index"), true)
    const indexInfo = indexBytes === null ? null : parseIndex(indexBytes)
    let sharedBytes: Buffer | null = null
    if (indexInfo?.split && indexInfo.split.sharedIndexOid !== "0".repeat(40)) {
      sharedBytes = regular(join(admin, `sharedindex.${indexInfo.split.sharedIndexOid}`))
      const sharedInfo = parseIndex(sharedBytes!)
      if (sharedInfo.split) throw new SnapshotFailure("local-state-unsupported", "unsupported-shared-index")
      const conflicts = [...new Set([...indexInfo.unmergedPaths, ...sharedInfo.unmergedPaths])].sort()
      if (conflicts.length) return { ok: false, reason: "unmerged-index", paths: conflicts }
    }
    if (indexInfo?.unmergedPaths.length) return { ok: false, reason: "unmerged-index", paths: indexInfo.unmergedPaths }
    scratch = scratchDirectory(area)
    fs.chmodSync(scratch, 0o700)
    const source: GitProfile = { cwd: root, gitDir: admin, indexFile: join(scratch, "unused-index") }
    const floor = await checkGitFloor(runner, root)
    if (!floor.ok || (floor.version.split(".").map((part, i) => Number(part) - LOCAL_GIT_FLOOR[i]).find(difference => difference !== 0) ?? 0) < 0) return { ok: false, reason: "git-unsupported" }
    const observed_head = sha(await runner.read(source, ["rev-parse", "--verify", "HEAD"]))
    const current = await runner.run(source, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    const branch = current.code === 0 ? current.stdout.toString("utf8").trimEnd() : null
    const evidenceStore = input.store ?? await initEvidenceStore(area, runner, { commonDir: common })
    const store = scratchStore(evidenceStore, scratch)
    const shallow = regular(join(common, "shallow"), true)
    if (shallow !== null) fs.writeFileSync(join(store.gitDir, "shallow"), shallow, { mode: 0o600 })
    const code = await resolveCodeHead(observed_head, gitCommitReader(async args => {
      const result = await runner.run(store.read, args)
      return { code: result.code, stdout: result.stdout.toString("utf8") }
    }))
    if (!code.ok) return { ok: false, reason: code.reason }
    const base = input.base === undefined ? await baseBranch(runner, source) : null
    const requested = await runner.run(source, ["rev-parse", "--verify", "--end-of-options", `${input.base ?? base!.ref}^{commit}`])
    if (requested.code !== 0) throw new SnapshotFailure("history-unavailable")
    const requested_base = sha(requested.stdout)
    const default_branch = base?.name ?? await baseDisplayName(runner, source, input.base!)
    const merge = await mergeBaseOutcome(runner, store.read, requested_base, code.code_head)
    const ahead = merge.ok ? Number((await runner.read(store.read, ["rev-list", "--count", `${merge.merge_base}..${observed_head}`])).toString().trim()) : null
    if (ahead !== null && (!Number.isSafeInteger(ahead) || ahead < 0)) throw new SnapshotFailure("history-unavailable")
    const mirror = join(scratch, "disk"), empty = join(scratch, "empty"), copiedIndex = join(store.gitDir, "index.copy")
    fs.mkdirSync(mirror, { mode: 0o700 }); fs.mkdirSync(empty, { mode: 0o700 }); fs.mkdirSync(join(store.gitDir, "info"), { recursive: true, mode: 0o700 })
    if (indexBytes !== null) fs.writeFileSync(copiedIndex, indexBytes, { mode: 0o600 })
    if (sharedBytes !== null) fs.writeFileSync(join(store.gitDir, `sharedindex.${indexInfo!.split!.sharedIndexOid}`), sharedBytes, { mode: 0o600 })
    for (const name of ["exclude", "attributes", "sparse-checkout"]) {
      const primary = name === "sparse-checkout" ? admin : common, secondary = primary === admin ? common : admin
      const bytes = regular(join(primary, "info", name), true) ?? (primary !== secondary ? regular(join(secondary, "info", name), true) : null)
      if (bytes !== null) fs.writeFileSync(join(store.gitDir, "info", name), bytes, { mode: 0o600 })
    }
    const sparseConfig: [string, string][] = indexInfo?.sparse ? [["core.sparseCheckout", "true"], ["core.sparseCheckoutCone", "true"], ["index.sparse", "true"]] : []
    const copiedRead: GitProfile = { ...store.read, indexFile: copiedIndex, workTree: empty, config: [...store.read.config ?? [], ["core.bare", "false"], ...sparseConfig] }
    let entries = indexInfo?.entries ?? []
    if (indexInfo?.split) {
      await runner.read({ ...copiedRead, ...store.write, indexFile: copiedIndex, workTree: empty }, ["update-index", "--no-split-index"])
      const full = parseIndex(regular(copiedIndex)!)
      if (!full.entries) throw new SnapshotFailure("local-state-unsupported", "split-index-expansion-failed")
      if (full.unmergedPaths.length) return { ok: false, reason: "unmerged-index", paths: full.unmergedPaths }
      entries = full.entries
    }
    if (indexBytes !== null) await runner.read(copiedRead, ["ls-files", "--sparse", "--stage", "-z"])
    const expanded: Entry[] = []
    for (const entry of entries) {
      if (entry.mode !== 0o040000) expanded.push(entry)
      else {
        const children = treeEntries(await runner.read(store.read, ["ls-tree", "-r", "-z", entry.oid]), entry.path)
        expanded.push(...children.map(child => ({ ...child, skipWorktree: true })))
      }
    }
    const disclosures: LocalDisclosure[] = [], disclose = (kind: string, path: string) => {
      let record = disclosures.find(item => item.kind === kind)
      if (!record) {
        if (disclosures.length >= LOCAL_DISCLOSURE_MAX_KINDS) throw new SnapshotFailure("local-state-unsupported", "disclosure-limit")
        disclosures.push(record = { kind, paths: [] })
      }
      if (record.paths!.includes(path)) return
      if (record.paths!.length >= LOCAL_DISCLOSURE_MAX_PATHS || path.length > LOCAL_DISCLOSURE_MAX_PATH_LENGTH) record.paths_truncated = (record.paths_truncated ?? 0) + 1
      else record.paths!.push(path)
    }
    const tracked = new Map(expanded.filter(entry => !isReviewStatePath(entry.path)).map(entry => [entry.path, entry]))
    const staged = [...tracked.values()].filter(entry => !entry.intentToAdd)
    const index_tree = await writeTree(runner, store, join(store.gitDir, "index.staged"), staged)
    const head_tree = await filteredCommitTree(runner, store, observed_head, join(store.gitDir, "index.head"))
    const base_tree = merge.ok ? await filteredCommitTree(runner, store, merge.merge_base, join(store.gitDir, "index.base")) : null
    const fullIndex = join(store.gitDir, "index.full")
    await writeIndex(runner, store, fullIndex, [...tracked.values()])
    const config: [string, string][] = [["core.bare", "false"]]
    for (const key of ["core.autocrlf", "core.eol"]) {
      const value = await effectiveConfig(runner, source, key)
      if (value !== null) config.push([key, value])
    }
    const filemode = (await effectiveConfig(runner, source, "core.filemode", "bool")) !== "false"
    const home = process.env.HOME && isAbsolute(process.env.HOME) ? process.env.HOME : homedir()
    const globalIgnore = await effectiveConfig(runner, source, "core.excludesfile", "path")
      ?? join(process.env.XDG_CONFIG_HOME && isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : join(home, ".config"), "git", "ignore")
    const ignoreBytes = ignoreFileBytes(resolve(root, globalIgnore), listingTime), ignoreCopy = join(scratch, "global-ignore")
    fs.writeFileSync(ignoreCopy, ignoreBytes ?? Buffer.alloc(0), { mode: 0o600 }); config.push(["core.excludesFile", ignoreCopy])
    const diskRead: GitProfile = { ...store.read, cwd: mirror, workTree: mirror, indexFile: fullIndex, config: [...store.read.config ?? [], ...config] }
    const diskWrite: GitProfile = { ...store.write, cwd: mirror, workTree: mirror, indexFile: fullIndex, config: [...store.write.config ?? [], ...config] }
    const mirrorListing = indexInfo?.sparse === true
    const nested = new Set<string>(), special = new Set<string>(), frozenAttributes = new Map<string, Buffer>(), trackedDirectories = new Set<string>()
    for (const path of tracked.keys()) for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) trackedDirectories.add(parent)
    async function inventory(directory: string, prefix = ""): Promise<void> {
      listingTime()
      const children = [...list(directory)].flatMap(name => {
        listingTime()
        const path = prefix + name
        return name.toLowerCase() === ".git" || isReviewStatePath(path) ? [] : [{ name, path, absolute: join(directory, name), stat: fs.lstatSync(join(directory, name)) }]
      })
      for (const child of children.filter(child => child.name === ".gitignore" || child.name === ".gitattributes")) {
        listingTime()
        let bytes: Buffer = Buffer.alloc(0)
        if (child.stat.isFile()) {
          const value = frozen(child.absolute, listingTime)
          if (value.kind !== "file") throw new SnapshotFailure("local-state-unsupported", "concurrent-modification", [child.path])
          bytes = value.bytes; frozenAttributes.set(child.path, bytes)
        } else if (!child.stat.isSymbolicLink()) {
          if (child.name === ".gitignore") throw new SnapshotFailure("local-state-unsupported", "ignore-rules-unavailable", [child.path])
          continue
        }
        const target = join(mirror, child.path)
        fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 }); fs.writeFileSync(target, bytes, { mode: 0o600 })
      }
      // Attribute metadata affects captured content even when its path is ignored.
      const candidates = children.filter(child => !trackedDirectories.has(child.path) && !tracked.has(child.path)
        && (child.stat.isDirectory() || child.name !== ".gitattributes" && !child.stat.isFile() && !child.stat.isSymbolicLink()))
      const ignored = new Set<string>()
      if (candidates.length) {
        const result = await runner.run(diskRead, ["check-ignore", "--no-index", "-z", "--stdin"], { input: Buffer.from(candidates.map(child => `${child.path}${child.stat.isDirectory() ? "/" : ""}\0`).join("")) })
        listingTime()
        if (result.code !== 0 && result.code !== 1) throw new SnapshotFailure("local-state-unsupported", "ignore-rules-unavailable")
        for (const path of result.stdout.toString("utf8").split("\0").filter(Boolean)) ignored.add(path.replace(/\/$/, ""))
      }
      for (const { path, absolute, stat } of children) {
        listingTime()
        if (ignored.has(path)) continue
        const target = join(mirror, path)
        if (stat.isDirectory()) {
          if (mirrorListing) fs.mkdirSync(target, { recursive: true, mode: 0o700 })
          if (tracked.get(path)?.mode === 0o160000 || fs.existsSync(join(absolute, ".git"))) {
            nested.add(path)
            if (mirrorListing) {
              fs.mkdirSync(join(target, ".git", "objects"), { recursive: true, mode: 0o700 })
              fs.mkdirSync(join(target, ".git", "refs"), { recursive: true, mode: 0o700 })
              fs.writeFileSync(join(target, ".git", "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 })
            }
          } else await inventory(absolute, `${path}/`)
        } else if (stat.isFile() || stat.isSymbolicLink()) {
          if (mirrorListing && !fs.existsSync(target)) fs.writeFileSync(target, Buffer.alloc(0), { mode: 0o600 })
        } else { special.add(path); disclose("special-file", path) }
      }
    }
    await inventory(root)
    for (const entry of tracked.values()) {
      if (entry.path.split("/").at(-1) !== ".gitattributes" || ![0o100644, 0o100755].includes(entry.mode) || fs.existsSync(join(mirror, entry.path))) continue
      const bytes = await runner.read(store.read, ["cat-file", "blob", entry.oid])
      fs.mkdirSync(dirname(join(mirror, entry.path)), { recursive: true, mode: 0o700 })
      fs.writeFileSync(join(mirror, entry.path), bytes, { mode: 0o600 })
    }
    const listingRead = mirrorListing ? diskRead : { ...store.read, cwd: root, workTree: root, indexFile: copiedIndex, config: [...store.read.config ?? [], ...config] }
    const untrackedPaths = (await runner.read(listingRead, ["ls-files", ...(mirrorListing ? ["--sparse"] : []), "-o", "--exclude-standard", "-z"])).toString("utf8").split("\0").filter(path => path && !isReviewStatePath(path.replace(/\/$/, "")))
    const nestedTracked = [...nested].filter(path => [...tracked.keys()].some(name => name === path || name.startsWith(`${path}/`)))
    const paths = [...new Set([...tracked.keys(), ...untrackedPaths.map(path => path.replace(/\/$/, "")), ...nestedTracked])]
      .filter(path => ![...nested].some(parent => path.startsWith(`${parent}/`)))
    const attributes = await runner.read(diskRead, ["check-attr", "-z", "--stdin", "filter"], { input: Buffer.from(paths.map(path => `${path}\0`).join("")) })
    const filtered = new Set<string>(), fields = attributes.toString("utf8").split("\0")
    for (let at = 0; at + 2 < fields.length; at += 3) if (!["unspecified", "unset"].includes(fields[at + 2])) filtered.add(fields[at])
    const disk: Entry[] = []
    for (const path of paths) {
      listingTime()
      const entry = tracked.get(path), absolute = join(root, path)
      if (entry?.intentToAdd) disclose("intent-to-add", path)
      if (entry?.assumeValid) disclose("assume-unchanged", path)
      const mismatch = exactPath(root, path, list)
      if (mismatch) {
        disclose(mismatch, path)
        if (entry && !entry.intentToAdd) disk.push(entry)
        continue
      }
      if (entry?.mode === 0o160000 || nested.has(path)) {
        disclose("nested-repository-or-submodule", path)
        const oid = submoduleHead(absolute, listingTime) ?? entry?.oid
        if (oid) disk.push({ path, mode: 0o160000, oid })
        continue
      }
      if (filtered.has(path)) {
        disclose("filter-unverified", path)
        if (entry && !entry.intentToAdd) { disk.push(entry); continue }
      }
      if (special.has(path)) { if (entry && !entry.intentToAdd) disk.push(entry); continue }
      const spool = join(scratch, "frozen-file"), value = frozen(absolute, listingTime, spool)
      if (value.kind === "absent") {
        if (entry?.skipWorktree && !entry.intentToAdd) disk.push(entry)
        continue
      }
      if (value.kind === "directory") continue
      if (value.kind === "special") {
        disclose("special-file", path)
        if (entry && !entry.intentToAdd) disk.push(entry)
        continue
      }
      if (entry?.skipWorktree) disclose("skip-worktree-present-on-disk", path)
      const mode = value.kind === "symlink" ? 0o120000 : !filemode ? entry && [0o100644, 0o100755].includes(entry.mode) ? entry.mode : 0o100644 : value.executable ? 0o100755 : 0o100644
      const bytes = frozenAttributes.get(path) ?? (value.kind === "symlink" ? value.bytes : undefined)
      const raw = bytes ? createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") : value.raw!
      if (value.tooLarge && raw !== entry?.oid) {
        disclose("file-too-large", path)
        if (entry && !entry.intentToAdd) disk.push(entry)
        continue
      }
      const oid = raw === entry?.oid ? raw : sha(await runner.read(diskWrite,
        ["hash-object", "-w", "--stdin", ...(value.kind === "symlink" || filtered.has(path) ? ["--no-filters"] : [`--path=${path}`])], bytes ? { input: bytes } : { inputFile: spool }))
      disk.push({ path, mode, oid })
    }
    fs.rmSync(join(store.gitDir, "info", "attributes"), { force: true })
    const worktree_tree = await writeTree(runner, store, join(store.gitDir, "index.disk"), disk)
    const objects = [...new Set([...staged, ...disk].filter(entry => entry.mode !== 0o160000).map(entry => entry.oid))]
    const checks = await runner.read(store.read, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: Buffer.from(objects.map(oid => `${oid}\n`).join("")) })
    if (checks.toString("utf8").split("\n").filter(Boolean).some(line => !/^[a-f0-9]{40} blob$/.test(line))) throw new SnapshotFailure("objects-unavailable")
    const snapshot: LocalSnapshot = { policy: "local-snapshot/1", head: observed_head, index_tree, worktree_tree,
      id: localSnapshotIdOf({ policy: "local-snapshot/1", head: observed_head, index_tree, worktree_tree }) }
    for (const disclosure of disclosures) disclosure.paths = [...new Set(disclosure.paths)].sort()
    return { ok: true, snapshot, observed_head, code_head: code.code_head, requested_base,
      merge_base: merge.ok ? merge.merge_base : null, merge_base_source: merge.ok ? "local" : null,
      ...(!merge.ok ? { patch_unavailable: merge.reason } : {}), branch, default_branch, ahead,
      index_tree, worktree_tree, head_tree, base_tree, views_differ: index_tree !== worktree_tree,
      dirty: index_tree !== head_tree || worktree_tree !== head_tree || disclosures.some(item => UNVERIFIED_DISCLOSURES.has(item.kind)), untracked: untrackedPaths.length, store: evidenceStore, disclosures,
      in_place_eligible: !indexInfo?.split && !indexInfo?.sparse && !indexInfo?.entries?.some(entry => entry.skipWorktree) }
  } catch (error) {
    if (error instanceof SnapshotFailure) return { ok: false, reason: error.reason, ...(error.detail ? { detail: error.detail } : {}), ...(error.paths ? { paths: error.paths.map(path => isAbsolute(path) ? relative(root, path) : path) } : {}) }
    return { ok: false, reason: "local-state-unsupported", detail: "capture-failed" }
  } finally {
    if (scratch !== undefined) fs.rmSync(scratch, { recursive: true, force: true })
  }
}

/** Validated object ids and fixed metadata form canonical commit bytes before an isolated write; the parent is never copied.
 * Hashing commit bytes invokes neither signing nor hooks, without an opt-out. */
export async function localSnapshotCommit(input: { runner: GitRunner; store: EvidenceStore; head: string; worktree_tree: string }): Promise<string> {
  const head = sha(input.head), tree = sha(input.worktree_tree)
  const env = {
    GIT_AUTHOR_NAME: "Corvus", GIT_AUTHOR_EMAIL: "snapshot@corvus.invalid", GIT_AUTHOR_DATE: "@946684800 +0000",
    GIT_COMMITTER_NAME: "Corvus", GIT_COMMITTER_EMAIL: "snapshot@corvus.invalid", GIT_COMMITTER_DATE: "@946684800 +0000",
  }
  const commit = `tree ${tree}\nparent ${head}\nauthor ${env.GIT_AUTHOR_NAME} <${env.GIT_AUTHOR_EMAIL}> ${env.GIT_AUTHOR_DATE.slice(1)}\ncommitter ${env.GIT_COMMITTER_NAME} <${env.GIT_COMMITTER_EMAIL}> ${env.GIT_COMMITTER_DATE.slice(1)}\n\nCorvus local snapshot\n`
  const profile = { ...input.store.write, env: { ...input.store.write.env, ...env }, config: [...input.store.write.config ?? [], ["commit.gpgSign", "false"] as const] }
  return sha(await input.runner.read(profile, ["hash-object", "-w", "--no-filters", "-t", "commit", "--stdin"], { input: Buffer.from(commit) }))
}

/** Bounded index copies and configuration reads precede live worktree reads against a private Git directory; failures return no profile.
 * A positive old index timestamp forces racy stat matches to be rehashed; diff refreshes only that private copy.
 * The runner deadline applies throughout; copied attributes disable content filters, without a bypass. */
export async function localLiveProfile(input: { repoRoot: string; head: string; area: RunArea; runner: GitRunner }): Promise<{ profile: GitProfile; configuredFilters: boolean }> {
  const { runner, area, repoRoot: root } = input
  const checkTime = () => { if (!runner.remainingMs()) throw new SnapshotFailure("local-state-unsupported", "listing-deadline") }
  const read = (path: string, optional = false) => regularBytes(path, optional, checkTime)
  const { admin, common } = directories(root, checkTime)
  const index = read(join(admin, "index"), true), info = index === null ? null : parseIndex(index)
  const store = await initEvidenceStore(area, runner, { commonDir: common })
  fs.mkdirSync(join(store.gitDir, "info"), { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(store.gitDir, "HEAD"), `${sha(input.head)}\n`, { mode: 0o600 })
  if (index !== null) {
    fs.writeFileSync(join(store.gitDir, "index"), index, { mode: 0o600 })
    fs.utimesSync(join(store.gitDir, "index"), 1, 1)
  }
  if (info?.split && info.split.sharedIndexOid !== "0".repeat(40)) {
    const name = `sharedindex.${info.split.sharedIndexOid}`
    fs.writeFileSync(join(store.gitDir, name), read(join(admin, name))!, { mode: 0o600 })
    fs.utimesSync(join(store.gitDir, name), 1, 1)
  }
  for (const name of ["shallow", "info/exclude", "info/attributes"]) {
    const bytes = read(join(common, name), true)
    if (bytes !== null) fs.writeFileSync(join(store.gitDir, name), bytes, { mode: 0o600 })
  }
  fs.appendFileSync(join(store.gitDir, "info", "attributes"), "\n* -filter\n", { mode: 0o600 })
  const source: GitProfile = { cwd: root, gitDir: admin, indexFile: join(store.gitDir, "unused-index"), config: [["core.fsmonitor", ""]] }
  const config: [string, string][] = [["core.bare", "false"], ["core.fsmonitor", ""], ["diff.autoRefreshIndex", "true"]]
  for (const key of ["core.autocrlf", "core.eol", "core.filemode", "core.symlinks", "core.ignorecase", "core.precomposeunicode"]) {
    const value = await effectiveConfig(runner, source, key, ["core.autocrlf", "core.eol"].includes(key) ? undefined : "bool")
    if (value !== null) config.push([key, value])
  }
  const home = process.env.HOME && isAbsolute(process.env.HOME) ? process.env.HOME : homedir()
  const xdg = process.env.XDG_CONFIG_HOME && isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : join(home, ".config")
  let configuredFilters = false
  for (const path of [join(xdg, "git", "config"), join(home, ".gitconfig"), null]) {
    if (path !== null) {
      try { if (!fs.statSync(path).isFile()) continue } catch (error) { if (missing(error)) continue; throw error }
    }
    const preferences = await runner.run(source, ["config", "--includes", ...(path === null ? [] : ["--file", path]), "--null", "--get-regexp", "^(diff\\.|core\\.(abbrev|quotepath)$)"], { maxBytes: 1024 * 1024 })
    if (preferences.code !== 0 && preferences.code !== 1) throw new SnapshotFailure("local-state-unsupported", "configuration-unavailable")
    for (const record of preferences.stdout.toString("utf8").split("\0").filter(Boolean)) {
      const separator = record.indexOf("\n"), key = separator < 0 ? record : record.slice(0, separator)
      if (key === "diff.external" || /\.(command|textconv|cachetextconv)$/.test(key)) continue
      config.push([key, separator < 0 ? "true" : record.slice(separator + 1)])
    }
    const filters = await runner.run(source, ["config", "--includes", ...(path === null ? [] : ["--file", path]), "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], { maxBytes: 1024 * 1024 })
    if (filters.code !== 0 && filters.code !== 1) throw new SnapshotFailure("local-state-unsupported", "configuration-unavailable")
    configuredFilters ||= filters.stdout.length > 0
  }
  const ignore = await effectiveConfig(runner, source, "core.excludesfile", "path")
    ?? join(process.env.XDG_CONFIG_HOME && isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : join(home, ".config"), "git", "ignore")
  const ignoreCopy = join(store.gitDir, "info", "global-ignore")
  fs.writeFileSync(ignoreCopy, ignoreFileBytes(resolve(root, ignore), checkTime) ?? Buffer.alloc(0), { mode: 0o600 })
  config.push(["core.excludesFile", ignoreCopy])
  checkTime()
  return { profile: { ...store.read, cwd: root, workTree: root, indexFile: join(store.gitDir, "index"), config: [...store.read.config ?? [], ...config] }, configuredFilters }
}
