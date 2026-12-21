import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

export type EntryFingerprint = { type: "file" | "symlink" | "dir"; mode: number; size: string; mtime_ns: string; sha256?: string } | { type: "other" }
export type IndexFingerprint = { bytes: string; size: string; mtime_ns: string }
export type RepositoryFingerprint = {
  head: string | null
  branch: string | null
  gitFile: string | null
  refs: Record<string, string>
  packedRefs: string | null
  index: IndexFingerprint | null
  sharedIndexes: Record<string, IndexFingerprint>
  config: string | null
  worktreeConfig: string | null
  shallow: string | null
  fetchHead: string | null
  origHead: string | null
  exclude: string | null
  attributes: string | null
  worktrees: string[]
  objects: Record<string, { size: string }>
  objectMtimes: Record<string, string>
  workingTree: Record<string, EntryFingerprint>
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

function present(path: string) {
  try { lstatSync(path); return true }
  catch (error) { if (missing(error)) return false; throw error }
}

function bytes(path: string): string | null {
  try { return readFileSync(path).toString("hex") }
  catch (error) { if (missing(error)) return null; throw error }
}

function indexFingerprint(path: string): IndexFingerprint | null {
  try {
    const stat = statSync(path, { bigint: true })
    return { bytes: readFileSync(path).toString("hex"), size: stat.size.toString(), mtime_ns: stat.mtimeNs.toString() }
  } catch (error) { if (missing(error)) return null; throw error }
}

function walk(root: string, visit: (path: string, name: string) => void, prefix = "") {
  let names: string[]
  try { names = readdirSync(root).sort() }
  catch (error) { if (missing(error)) return; throw error }
  for (const name of names) {
    const path = join(root, name), key = prefix ? `${prefix}/${name}` : name
    visit(path, key)
    if (lstatSync(path).isDirectory()) walk(path, visit, key)
  }
}

function entryFingerprint(path: string): EntryFingerprint {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() && !stat.isSymbolicLink() && !stat.isDirectory()) return { type: "other" }
  return {
    type: stat.isFile() ? "file" : stat.isSymbolicLink() ? "symlink" : "dir",
    mode: Number(stat.mode), size: stat.size.toString(), mtime_ns: stat.mtimeNs.toString(),
    ...(!stat.isDirectory() ? { sha256: createHash("sha256").update(stat.isSymbolicLink() ? readlinkSync(path, { encoding: "buffer" }) : readFileSync(path)).digest("hex") } : {}),
  }
}

function gitDirectories(root: string) {
  const dotGit = join(root, ".git")
  if (!present(dotGit)) {
    if (!present(join(root, "HEAD")) || !present(join(root, "objects"))) throw new Error("Expected a repository root")
    return { admin: root, common: root, gitFile: null, bare: true }
  }
  const stat = lstatSync(dotGit)
  let admin = dotGit, gitFile: string | null = null
  if (stat.isFile()) {
    const content = readFileSync(dotGit)
    const match = /^gitdir: (.+)\r?\n?$/.exec(content.toString("utf8"))
    if (!match) throw new Error("Invalid repository administration pointer")
    admin = resolve(root, match[1].trimEnd())
    gitFile = content.toString("hex")
  } else if (!stat.isDirectory()) throw new Error("Unsupported repository administration entry")
  const commonFile = bytes(join(admin, "commondir"))
  const common = commonFile === null ? admin : resolve(admin, Buffer.from(commonFile, "hex").toString("utf8").trimEnd())
  return { admin, common, gitFile, bare: false }
}

export function fingerprintRepository(root: string): RepositoryFingerprint {
  const { admin, common, gitFile, bare } = gitDirectories(root)
  const head = bytes(join(admin, "HEAD")), refs: Record<string, string> = Object.create(null), sharedIndexes: Record<string, IndexFingerprint> = Object.create(null)
  for (const [prefix, directory] of [["refs", common], ...(admin === common ? [] : [["worktree/refs", admin]])]) {
    walk(join(directory, "refs"), (path, name) => {
      if (lstatSync(path).isFile()) refs[`${prefix}/${name}`] = readFileSync(path).toString("hex")
    })
  }
  for (const directory of new Set([admin, common])) {
    for (const name of readdirSync(directory).sort().filter(name => name.startsWith("sharedindex."))) {
      const key = directory === admin ? name : `common/${name}`
      sharedIndexes[key] = indexFingerprint(join(directory, name))!
    }
  }
  const objects: RepositoryFingerprint["objects"] = Object.create(null), objectMtimes: Record<string, string> = Object.create(null), worktrees: string[] = []
  walk(join(common, "objects"), (path, name) => {
    const stat = lstatSync(path, { bigint: true })
    if (stat.isFile()) { objects[name] = { size: stat.size.toString() }; objectMtimes[name] = stat.mtimeNs.toString() }
  })
  walk(join(common, "worktrees"), (_path, name) => worktrees.push(name))
  const workingTree: Record<string, EntryFingerprint> = Object.create(null)
  if (!bare) {
    for (const name of readdirSync(root).sort().filter(name => name !== ".git")) {
      const path = join(root, name)
      workingTree[name] = entryFingerprint(path)
      if (lstatSync(path).isDirectory()) walk(path, (child, key) => { workingTree[`${name}/${key}`] = entryFingerprint(child) })
    }
  }
  const headText = head === null ? "" : Buffer.from(head, "hex").toString("utf8")
  return {
    head, branch: /^ref: refs\/heads\/(.+)\r?\n?$/.exec(headText)?.[1].trimEnd() ?? null, gitFile, refs,
    packedRefs: bytes(join(common, "packed-refs")), index: indexFingerprint(join(admin, "index")), sharedIndexes,
    config: bytes(join(common, "config")), worktreeConfig: bytes(join(admin, "config.worktree")),
    shallow: bytes(join(common, "shallow")), fetchHead: bytes(join(admin, "FETCH_HEAD")), origHead: bytes(join(admin, "ORIG_HEAD")),
    exclude: bytes(join(common, "info/exclude")), attributes: bytes(join(common, "info/attributes")),
    worktrees, objects, objectMtimes, workingTree,
  }
}

export function diffFingerprints(before: RepositoryFingerprint, after: RepositoryFingerprint, options: { objectMtimes?: "strict" | "ignore" } = {}): string[] {
  const differences: string[] = []
  function compare(left: unknown, right: unknown, path: string) {
    if (Object.is(left, right)) return
    if (left !== null && right !== null && typeof left === "object" && typeof right === "object") {
      const a = left as Record<string, unknown>, b = right as Record<string, unknown>
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) compare(a[key], b[key], path ? `${path}.${key}` : key)
    } else differences.push(`${path}: ${JSON.stringify(left) ?? "absent"} → ${JSON.stringify(right) ?? "absent"}`)
  }
  for (const key of Object.keys(before) as (keyof RepositoryFingerprint)[]) {
    if (key !== "objectMtimes" || options.objectMtimes !== "ignore") compare(before[key], after[key], key)
  }
  return differences
}

const temporaryRoots = new Set<string>()

function temporaryDirectory() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "review-repository-")))
  temporaryRoots.add(path)
  return path
}

function removeTemporaryDirectory(path: string) {
  rmSync(path, { recursive: true, force: true })
  temporaryRoots.delete(path)
}

/* Resolve existing ancestors before writes so only live fixture roots pass; escapes throw with no bypass. */
function ownedPath(path: string) {
  const resolved = resolve(path)
  let ancestor = resolved
  while (!present(ancestor) && ancestor !== dirname(ancestor)) ancestor = dirname(ancestor)
  const actual = resolve(realpathSync(ancestor), relative(ancestor, resolved))
  if (![...temporaryRoots].some(root => actual === root || actual.startsWith(`${root}${sep}`))) throw new Error("Fixture paths must stay inside a fixture-owned temporary directory")
  return actual
}

export function withTemporaryDirectory<T>(callback: (directory: string) => T): T {
  const directory = temporaryDirectory()
  try {
    const value = callback(directory)
    if (value && typeof (value as unknown as PromiseLike<unknown>).then === "function") return Promise.resolve(value).finally(() => removeTemporaryDirectory(directory)) as T
    removeTemporaryDirectory(directory)
    return value
  } catch (error) { removeTemporaryDirectory(directory); throw error }
}

function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")))
}

export type FixtureRepository = {
  root: string
  env: NodeJS.ProcessEnv
  git: (args: readonly string[], options?: { input?: string | Buffer }) => Buffer
  cleanup: () => void
}
export type FixtureOptions = { branch?: string; files?: Record<string, string | Buffer>; bare?: boolean; initialCommit?: boolean }
type FixtureState = { parent: string; controls: string; empty: string; hostile?: HostileConfig }
const fixtures = new WeakMap<FixtureRepository, FixtureState>()
const identity = { GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" }

function fixtureState(repo: FixtureRepository) {
  const state = fixtures.get(repo)
  if (!state) throw new Error("Expected a fixture-owned repository")
  return state
}

function prepareFixture() {
  const parent = temporaryDirectory(), root = join(parent, "repository"), controls = join(parent, "controls"), empty = join(controls, "empty")
  mkdirSync(root)
  mkdirSync(empty, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...cleanEnvironment(), ...identity, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TEMPLATE_DIR: empty, GIT_TERMINAL_PROMPT: "0" }
  const settings = [
    `core.hooksPath=${empty}`, "core.fsmonitor=false", "core.sshCommand=false", "core.askPass=false", "credential.helper=",
    "filter.preservation.required=false", "filter.preservation.process=", "filter.preservation.clean=", "filter.preservation.smudge=",
    "diff.external=", "diff.preservation.textconv=", "protocol.allow=never", "protocol.file.allow=always", "gc.auto=0",
  ]
  const git: FixtureRepository["git"] = (args, options = {}) => {
    const result = spawnSync("git", ["--no-pager", ...settings.flatMap(value => ["-c", value]), ...args], { cwd: root, env, input: options.input })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Fixture git ${args.join(" ")} failed (${result.status}): ${result.stderr.toString()}`)
    return result.stdout
  }
  const repo: FixtureRepository = { root, env, git, cleanup: () => removeTemporaryDirectory(parent) }
  fixtures.set(repo, { parent, controls, empty })
  return repo
}

function initializeIdentity(repo: FixtureRepository) {
  repo.git(["config", "user.name", identity.GIT_AUTHOR_NAME])
  repo.git(["config", "user.email", identity.GIT_AUTHOR_EMAIL])
}

export function createFixtureRepository(options: FixtureOptions = {}): FixtureRepository {
  const repo = prepareFixture()
  try {
    repo.git(["init", ...(options.bare ? ["--bare"] : []), "-b", options.branch ?? "main"])
    initializeIdentity(repo)
    if (!options.bare && options.initialCommit !== false) commitFiles(repo, options.files ?? { "file.txt": "initial\n" }, "Initial content")
    return repo
  } catch (error) { repo.cleanup(); throw error }
}

export function commitFiles(repo: FixtureRepository, files: Record<string, string | Buffer | null>, message = "Update content"): string {
  fixtureState(repo)
  for (const [name, content] of Object.entries(files)) {
    const path = resolve(repo.root, name), rel = relative(repo.root, path)
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || rel.split(sep).includes(".git")) throw new Error("Commit paths must be working-tree entries")
    ownedPath(path)
    if (content === null) rmSync(path, { force: true })
    else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content) }
  }
  repo.git(["--literal-pathspecs", "add", "--all", "--", ...Object.keys(files)])
  repo.git(["commit", "--allow-empty", "-m", message])
  return repo.git(["rev-parse", "HEAD"]).toString().trim()
}

export function createBranch(repo: FixtureRepository, name: string, ref = "HEAD"): string {
  repo.git(["branch", name, ref])
  return repo.git(["rev-parse", "--verify", `refs/heads/${name}`]).toString().trim()
}

export function createBareRemote(source: FixtureRepository): FixtureRepository {
  fixtureState(source)
  const repo = prepareFixture()
  try {
    repo.git(["clone", "--bare", "--no-local", source.root, "."])
    initializeIdentity(repo)
    return repo
  } catch (error) { repo.cleanup(); throw error }
}

export function createLinkedWorktree(source: FixtureRepository, options: { branch?: string; ref?: string } = {}): FixtureRepository {
  fixtureState(source)
  const repo = prepareFixture(), remove = repo.cleanup
  try {
    source.git(["worktree", "add", ...(options.branch ? ["-b", options.branch] : ["--detach"]), repo.root, options.ref ?? "HEAD"])
    repo.cleanup = () => {
      try { if (existsSync(source.root) && existsSync(repo.root)) source.git(["worktree", "remove", "--force", repo.root]) }
      finally { remove() }
    }
    return repo
  } catch (error) { remove(); throw error }
}

export function createShallowClone(source: FixtureRepository, depth = 1): FixtureRepository {
  fixtureState(source)
  if (!Number.isSafeInteger(depth) || depth < 1) throw new Error("Clone depth must be a positive integer")
  const repo = prepareFixture()
  try {
    repo.git(["clone", "--depth", String(depth), "--no-local", pathToFileURL(source.root).href, "."])
    initializeIdentity(repo)
    return repo
  } catch (error) { repo.cleanup(); throw error }
}

function quote(value: string) { return `'${value.replaceAll("'", `'"'"'`)}'` }

export type HostileConfig = { markerFile: string; programs: Record<string, string>; globalConfig: string; systemConfig: string; decoyGitDir: string; decoyIndex: string }

export function installHostileConfig(repo: FixtureRepository): HostileConfig {
  const state = fixtureState(repo)
  if (state.hostile) return state.hostile
  const markerFile = join(repo.root, "hostile-markers.log"), programs: Record<string, string> = Object.create(null), hooks = join(state.controls, "hooks")
  mkdirSync(hooks)
  function program(name: string, body: string, path = join(state.controls, name)) {
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' ${quote(name)} >> ${quote(markerFile)}\n${body}\n`, { mode: 0o755 })
    programs[name] = path
    return quote(path)
  }
  const clean = program("clean", "cat"), smudge = program("smudge", "cat"), processFilter = program("process", "exit 1")
  const external = program("external-diff", "exit 1"), textconv = program("textconv", 'cat -- "$1"')
  const monitor = program("fsmonitor", "exit 1"), pager = program("pager", "cat"), ssh = program("ssh", "exit 1")
  for (const name of ["post-index-change", "post-checkout", "pre-push", "reference-transaction", "pre-commit", "post-commit", "post-merge", "post-rewrite", "pre-rebase"]) program(name, "exit 0", join(hooks, name))
  const entries = [
    ["filter.preservation.clean", clean], ["filter.preservation.smudge", smudge], ["filter.preservation.process", processFilter], ["filter.preservation.required", "true"],
    ["diff.external", external], ["diff.preservation.textconv", textconv], ["core.fsmonitor", monitor], ["core.hooksPath", hooks], ["core.pager", pager], ["core.sshCommand", ssh],
  ]
  for (const [key, value] of entries) repo.git(["config", "--local", key, value])
  const attributes = join(repo.root, ".gitattributes")
  writeFileSync(attributes, `${existsSync(attributes) ? readFileSync(attributes, "utf8").replace(/\n?$/, "\n") : ""}* filter=preservation diff=preservation\n`)
  const config = entries.map(([key, value]) => {
    const [section, ...rest] = key.split("."), name = rest.pop()!
    return `[${section}${rest.length ? ` ${JSON.stringify(rest.join("."))}` : ""}]\n\t${name} = ${JSON.stringify(value)}\n`
  }).join("")
  const globalConfig = join(state.controls, "global.config"), systemConfig = join(state.controls, "system.config")
  writeFileSync(globalConfig, config)
  writeFileSync(systemConfig, config)
  const decoyGitDir = join(state.controls, "decoy.git"), decoyIndex = join(state.controls, "decoy.index")
  repo.git(["init", "--bare", "-b", "main", decoyGitDir])
  const { admin } = gitDirectories(repo.root)
  writeFileSync(decoyIndex, existsSync(join(admin, "index")) ? readFileSync(join(admin, "index")) : Buffer.alloc(0))
  state.hostile = { markerFile, programs, globalConfig, systemConfig, decoyGitDir, decoyIndex }
  return state.hostile
}

export function hostileEnvironment(repo: FixtureRepository): NodeJS.ProcessEnv {
  const hostile = installHostileConfig(repo), env: NodeJS.ProcessEnv = { ...repo.env }
  delete env.GIT_CONFIG_NOSYSTEM
  return {
    ...env, GIT_CONFIG_GLOBAL: hostile.globalConfig, GIT_CONFIG_SYSTEM: hostile.systemConfig,
    GIT_EXTERNAL_DIFF: quote(hostile.programs["external-diff"]), GIT_DIFF_OPTS: "--unified=1",
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: quote(hostile.programs.fsmonitor),
    GIT_CONFIG_KEY_1: "core.hooksPath", GIT_CONFIG_VALUE_1: dirname(hostile.programs["post-checkout"]),
    GIT_DIR: hostile.decoyGitDir, GIT_INDEX_FILE: hostile.decoyIndex,
  }
}

export function readMarkers(repo: FixtureRepository): string[] {
  const hostile = fixtureState(repo).hostile
  if (!hostile || !existsSync(hostile.markerFile)) return []
  return readFileSync(hostile.markerFile, "utf8").split("\n").filter(Boolean)
}

export function makeStatDirty(file: string): void {
  ownedPath(file)
  const before = statSync(file, { bigint: true })
  utimesSync(file, Number(before.atimeNs) / 1e9, Number(before.mtimeNs + 2_000_000_000n) / 1e9)
  if (statSync(file, { bigint: true }).mtimeNs === before.mtimeNs) throw new Error("Filesystem did not update the modification time")
}

export type GitCall = { argv: string[]; cwd: string; envNames: string[]; env: Record<string, string> }

/** At invocation, only allowlisted environment values are logged; other values are always omitted to avoid credential disclosure. */
export function createRecordingGit(dir: string): { path: string; gitPath: string; logPath: string; env: NodeJS.ProcessEnv; readGitCalls: () => GitCall[]; cleanup: () => void } {
  const path = ownedPath(dir)
  let realGit: string | undefined
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = resolve(directory || ".", "git")
    try { accessSync(candidate, constants.X_OK); if (statSync(candidate).isFile()) { realGit = realpathSync(candidate); break } }
    catch (error) { if (!missing(error) && (error as NodeJS.ErrnoException).code !== "EACCES") throw error }
  }
  if (!realGit) throw new Error("Git is unavailable through PATH")
  mkdirSync(path, { recursive: true })
  const gitPath = join(path, "git"), logPath = join(path, "calls.jsonl"), logger = join(path, "record-git.cjs")
  for (const file of [gitPath, logPath, logger]) if (present(file)) throw new Error("Recording files already exist")
  const safeVariables = ["PATH", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT", "GIT_OPTIONAL_LOCKS", "GIT_ATTR_NOSYSTEM", "GIT_NO_REPLACE_OBJECTS", "GIT_TERMINAL_PROMPT", "GIT_SHALLOW_FILE", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_DIFF_OPTS", "XDG_CACHE_HOME"]
  writeFileSync(logPath, "")
  writeFileSync(logger, `const { appendFileSync } = require("node:fs");\nconst names = Object.keys(process.env).sort();\nconst allowed = new Set(${JSON.stringify(safeVariables)});\nconst env = Object.fromEntries(names.filter(name => allowed.has(name)).map(name => [name, process.env[name]]));\nappendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), envNames: names, env }) + "\\n");\n`)
  writeFileSync(gitPath, `#!/bin/sh\n${quote(process.execPath)} ${quote(logger)} "$@" || exit $?\nexec ${quote(realGit)} "$@"\n`, { mode: 0o755 })
  return {
    path, gitPath, logPath, env: { ...cleanEnvironment(), PATH: `${path}${delimiter}${process.env.PATH ?? ""}` },
    readGitCalls: () => readFileSync(logPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as GitCall),
    cleanup: () => { for (const file of [gitPath, logPath, logger]) rmSync(file, { force: true }) },
  }
}
