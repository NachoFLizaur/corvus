import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chownSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

export const ROOT = resolve(import.meta.dir, "../../..")
export const CLI = resolve(ROOT, "bin", "cli.mjs")
const packageJson = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf-8")) as { version: string }
export const ENTRY = `corvus-ai@${packageJson.version}`
export const COMMAND = `npx ${ENTRY}`
export const NODE = Bun.which("node") ?? process.execPath
export const RUN_MODES: readonly { readonly args: readonly string[] }[] = [{ args: [] }, { args: ["--dry-run"] }]
export const LOAD_CLAUSE = "; it is expected to load."
export const DUPLICATE = "expected to fail as a duplicate (Duplicate plugin ID: corvus)"
export const FINISH = "To finish, if the predictions above hold:"
export const SCOPE_LINE = "[info]  Predictions go by package name in the config files inspected; OpenCode decides by the plugin id a package exports, so a plugin under another name can change the result."

/** The result headline for a pin that was saved, would be saved or is already saved in a global file and is predicted to load. */
export const resultLine = (write: "saved" | "planned" | "kept" = "saved", file = "opencode.json"): string =>
  `${write === "saved" ? `Saved "${ENTRY}"` : write === "planned" ? `Would save "${ENTRY}"` : `"${ENTRY}" is already saved`} in "${file}"${LOAD_CLAUSE}`

export interface Sandbox {
  readonly root: string
  readonly cwd: string
  readonly configDir: string
  readonly env: Record<string, string>
}

export interface Result {
  readonly status: number | null
  readonly output: string
}

const roots: string[] = []

export function cleanupSandboxes(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
}

export function createSandbox(options: { readonly xdg: boolean }): Sandbox {
  const root = realpathSync(mkdtempSync(join(selectTemporaryRoot(), "corvus-cli-v2-")))
  roots.push(root)
  assertIsolatedAncestors({ root })
  const home = join(root, "home")
  const cwd = join(root, "work")
  const xdgConfig = join(root, "xdg-config")
  const configDir = options.xdg ? join(xdgConfig, "opencode") : join(home, ".config", "opencode")
  const bin = join(root, "bin")
  const temp = join(root, "tmp")
  mkdirSync(cwd, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(bin)
  mkdirSync(temp)
  symlinkSync(NODE, join(bin, "node"))
  return {
    root, cwd, configDir,
    env: {
      HOME: home, PATH: bin, TMPDIR: temp, XDG_CACHE_HOME: join(root, "cache"),
      ...(options.xdg ? { XDG_CONFIG_HOME: xdgConfig } : {}),
    },
  }
}

function ancestorConfig(directory: string, exists: (path: string) => boolean): string | undefined {
  let current = directory
  while (true) {
    for (const name of ["opencode.json", "opencode.jsonc", ".opencode"]) {
      const candidate = join(current, name)
      if (exists(candidate)) return candidate
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

/** Return the first candidate temporary root with no OpenCode config above it; throw naming the configs when none qualifies. */
export function selectTemporaryRoot({ candidates = [tmpdir(), join(sep, "tmp")], exists = existsSync, canonicalize = realpathSync }: {
  candidates?: readonly string[]; exists?: (path: string) => boolean; canonicalize?: (path: string) => string
} = {}): string {
  const failures: string[] = []
  for (const candidate of [...new Set(candidates)]) {
    let root: string
    try { root = canonicalize(candidate) } catch { failures.push(`unavailable directory ${candidate}`); continue }
    const config = ancestorConfig(root, exists)
    if (!config) return root
    failures.push(config)
  }
  throw new Error(`No isolated installer temporary root: ${failures.join("; ")}`)
}

/** Throw when an ancestor of the sandbox holds an OpenCode config. */
export function assertIsolatedAncestors(sandbox: Pick<Sandbox, "root">): void {
  const config = ancestorConfig(dirname(sandbox.root), existsSync)
  if (config) throw new Error(`Config outside installer sandbox: ${config}`)
}

export function run(sandbox: Sandbox, args: readonly string[], cli = CLI, input?: string): Result {
  assertIsolatedAncestors(sandbox)
  const captureDir = mkdtempSync(join(sandbox.env.TMPDIR, "corvus-cli-output-"))
  const captureFile = join(captureDir, "output")
  const fd = openSync(captureFile, "wx")
  try {
    const result = spawnSync(NODE, [cli, ...args], {
      cwd: sandbox.cwd, env: sandbox.env, encoding: "utf-8", input,
      stdio: [input === undefined ? "ignore" : "pipe", fd, fd],
    })
    if (result.error !== undefined) throw result.error
    return { status: result.status, output: readFileSync(captureFile, "utf-8") }
  } finally {
    closeSync(fd)
    rmSync(captureDir, { recursive: true, force: true })
  }
}

export function runAfterPrompt(sandbox: Sandbox, args: readonly string[], action: (output: string) => void, input = "y\n", { cli = CLI, beforeSecond }: {
  cli?: string; beforeSecond?: (output: string) => void
} = {}): Promise<Result> {
  assertIsolatedAncestors(sandbox)
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [cli, ...args], { cwd: sandbox.cwd, env: sandbox.env, stdio: ["pipe", "pipe", "pipe"] })
    let output = ""
    let answered = false
    let secondAnswered = false
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("confirmation prompt did not arrive")) }, 15000)
    child.on("error", error => { clearTimeout(timeout); reject(error) })
    child.stdout.on("data", data => {
      output += data.toString()
      if (!answered && output.includes("[y/N]")) {
        answered = true
        try { action(output); if (beforeSecond) child.stdin.write(input); else child.stdin.end(input) } catch (error) { child.kill("SIGKILL"); clearTimeout(timeout); reject(error) }
      }
      if (beforeSecond && !secondAnswered && output.split("[y/N]").length > 2) {
        secondAnswered = true
        try { beforeSecond(output); child.stdin.end(input) } catch (error) { child.kill("SIGKILL"); clearTimeout(timeout); reject(error) }
      }
    })
    child.stderr.on("data", data => { output += data.toString() })
    child.on("close", status => { clearTimeout(timeout); resolve({ status, output }) })
  })
}

export const configFile = (sandbox: Sandbox, name = "opencode.json"): string => join(sandbox.configDir, name)

export const seed = (sandbox: Sandbox, contents: string, name = "opencode.json"): string => {
  const file = configFile(sandbox, name)
  writeFileSync(file, contents)
  return file
}

export const readRaw = (file: string): string => readFileSync(file, "utf-8")
export const readData = (file: string): Record<string, unknown> => JSON.parse(readRaw(file)) as Record<string, unknown>

export function snapshot(sandbox: Sandbox, { modes = false }: { modes?: boolean } = {}): Record<string, string> {
  const contents: Record<string, string> = {}
  const visit = (relative: string): void => {
    for (const entry of readdirSync(join(sandbox.root, relative), { withFileTypes: true })) {
      const name = join(relative, entry.name)
      const file = join(sandbox.root, name)
      const prefix = modes ? `mode:${(lstatSync(file).mode & 0o7777).toString(8)};` : ""
      if (entry.isDirectory()) {
        contents[name] = `${prefix}directory`
        visit(name)
      } else if (entry.isSymbolicLink()) contents[name] = `${prefix}symlink:${readlinkSync(file)}`
      else contents[name] = `${prefix}file:${readFileSync(file).toString("base64")}`
    }
  }
  visit("")
  return contents
}

/** Record inode, owner, group, mode, link count, size and modification and change times of each path and everything under it,
 * plus the access-control and extended-attribute listing where the platform's `ls` prints one. */
export function metadataOf(paths: readonly string[]): Record<string, string> {
  const found: Record<string, string> = {}
  const visit = (path: string): void => {
    const stat = lstatSync(path, { bigint: true })
    const listing = process.platform === "darwin" ? spawnSync("/bin/ls", ["-lde@", path], { encoding: "utf-8" }).stdout.split("\n").slice(1).join("\n") : ""
    found[path] = [stat.ino, stat.uid, stat.gid, stat.mode.toString(8), stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs, listing].join(" ")
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name))
  }
  for (const path of paths) visit(path)
  return found
}

export function writeFixture(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, contents)
}

export function localPluginFixture(sandbox: Sandbox, file: string, form: "url" | "relative" | "absolute", name = "corvus-ai") {
  const directory = join(sandbox.root, "local-plugin")
  writeFixture(join(directory, "package.json"), JSON.stringify({ name }))
  writeFixture(join(directory, "server.js"), 'throw new Error("local plugin code must not execute during inspection")\n')
  const fromConfig = relative(dirname(file), directory)
  const spec = form === "url" ? pathToFileURL(directory).href : form === "absolute" ? directory
    : fromConfig.startsWith(".") ? fromConfig : `./${fromConfig}`
  return { directory, spec }
}

export function fakeCheckout(sandbox: Sandbox): string {
  const root = join(sandbox.root, "checkout")
  mkdirSync(root)
  writeFixture(join(root, "package.json"), '{"name":"corvus-ai"}')
  for (const name of ["agent", "command", "skill"]) cpSync(join(ROOT, name), join(root, name), { recursive: true })
  writeFixture(join(root, "agent/corvus.md"), "locally edited agent\n")
  writeFixture(join(root, "skill/user-extra/SKILL.md"), "user-added skill\n")
  return root
}

export function stageInstaller(sandbox: Sandbox, { corpus = false }: { corpus?: boolean } = {}): string {
  const root = join(sandbox.root, "installer")
  const cli = join(root, "bin/cli.mjs")
  cpSync(dirname(CLI), dirname(cli), { recursive: true })
  if (corpus) for (const name of ["agent", "command", "skill"]) cpSync(join(ROOT, name), join(root, name), { recursive: true })
  mkdirSync(join(root, "node_modules"))
  symlinkSync(join(ROOT, "node_modules/jsonc-parser"), join(root, "node_modules/jsonc-parser"))
  writeFixture(join(root, "package.json"), JSON.stringify({ name: "corvus-ai", version: packageJson.version }))
  return cli
}

export const MIGRATION_FOLDER = ".corvus-ai-migration"
export const EVERY_FLOW: readonly { readonly args: readonly string[] }[] = [
  [], ["--dry-run"], ["--uninstall", "--force"], ["--uninstall", "--force", "--dry-run"], ["--migrate", "--force"], ["--migrate", "--force", "--dry-run"],
].map(args => ({ args }))

/** Copy packaged items into the config directory at the given relative paths, or under `to` when it is given. */
export function copyPackaged(sandbox: Sandbox, names: readonly string[], to = sandbox.configDir): string[] {
  return names.map(name => {
    const path = join(to, name)
    mkdirSync(dirname(path), { recursive: true })
    cpSync(join(ROOT, name.replace(/^(agent|command|skill)s\//, "$1/")), path, { recursive: true })
    return path
  })
}

/** Kill a real `--migrate --force` before its config write ("set-aside") or after the config is saved and before the first set-aside item is deleted ("saved"); returns the folder it left. */
export function interruptMigration(sandbox: Sandbox, state: "set-aside" | "saved" = "set-aside"): string {
  const killed = state === "set-aside" ? runKilledAtCall(sandbox, ["--migrate", "--force"], "openSync") : runKilledAtCall(sandbox, ["--migrate", "--force"], "unlinkSync", "after")
  if (!killed.killed) throw new Error(`migration was not interrupted: ${killed.output}`)
  return join(sandbox.configDir, MIGRATION_FOLDER)
}

export const FORMER_RECORD = ".corvus-ai-commit.json"
export const FORMER_RECORD_TEMPORARY = `${FORMER_RECORD}.01234567-89ab-4cde-8fab-0123456789ab.tmp`
export const COMMIT_ORIGINAL = ['{"plugins":["corvus-ai@0.11.2"],"note":"one"}', '{"plugins":["corvus-ai@0.11.2"],"note":"two"}'] as const
export const COMMIT_INSTALLED = [`{"plugins":["${ENTRY}"],"note":"one"}`, '{"plugins":[],"note":"two"}'] as const
export const COMMIT_UNINSTALLED = ['{"note":"one"}', '{"note":"two"}'] as const

/** Plant a well-formed file in the format an earlier installer version wrote under the former record name. */
export function plantFormerRecord(sandbox: Sandbox, original: readonly string[] = COMMIT_ORIGINAL, planned: readonly string[] = COMMIT_INSTALLED): string {
  const digest = (text: string): string => createHash("sha256").update(text).digest("hex")
  const record = join(sandbox.configDir, FORMER_RECORD)
  writeFixture(record, JSON.stringify({ version: 1, documents: ["opencode.json", "opencode.jsonc"].map((referent, index) => ({
    referent, existed: true, originalSha256: digest(original[index]!), plannedSha256: digest(planned[index]!),
  })) }))
  return record
}

export const backupOf = (file: string): string => `${file}.corvus-backup`
export const backupLines = (output: string): string[] => output.split("\n").filter(line => line.includes("is taken:"))

export interface BackupReport { backup: string; lines: string[]; keep?: string; restore?: string }

/** Split the output into one report per backup name that is taken: its lines without level and indentation, and the commands it prints, by what each does. */
export function backupReports(output: string): BackupReport[] {
  const reports: BackupReport[] = []
  for (const line of output.split("\n")) {
    const text = line.replace(/^\[warn\]\s+/, "")
    if (!line.startsWith("[warn]")) { if (line.startsWith("[")) break; continue }
    if (text.includes("is taken: ")) reports.push({ backup: JSON.parse(text.slice(text.indexOf("is taken: ") + 10, -1)) as string, lines: [text] })
    else if (reports.length && /^\[warn\]\s{3,}/.test(line)) reports.at(-1)!.lines.push(text)
    else if (reports.length) break
  }
  for (const report of reports) {
    const after = (label: string): string | undefined => { const at = report.lines.findIndex(text => text.startsWith(label)); return at < 0 ? undefined : report.lines[at + 1] }
    const keep = after("To keep the current config")
    const restore = after("To go back to the backup")
    Object.assign(report, keep === undefined ? {} : { keep }, restore === undefined ? {} : { restore })
  }
  return reports
}

/** Run a printed command line the way a user would paste it into a shell. */
export function runPrinted(sandbox: Sandbox, command: string): number | null {
  return spawnSync("/bin/sh", ["-c", command], { cwd: sandbox.cwd, env: { PATH: "/usr/bin:/bin" }, encoding: "utf-8" }).status
}

/** Run the installer under a given umask. */
export function runWithUmask(sandbox: Sandbox, umask: string, args: readonly string[]): Result {
  const result = spawnSync("/bin/sh", ["-c", `umask ${umask}; exec "$0" "$@" 2>&1`, NODE, CLI, ...args], { cwd: sandbox.cwd, env: sandbox.env, encoding: "utf-8" })
  if (result.error !== undefined) throw result.error
  return { status: result.status, output: result.stdout }
}

export const ATTRIBUTE_TOOLS = process.platform === "darwin"

/** Give a file a group other than the process's own when one is available and, where the platform has the tools, an access-control entry and an extended attribute. */
export function decorate(file: string): void {
  const other = (process.getgroups?.() ?? []).find(group => group !== lstatSync(file).gid)
  if (other !== undefined) chownSync(file, lstatSync(file).uid, other)
  if (!ATTRIBUTE_TOOLS) return
  for (const [tool, args] of [["/bin/chmod", ["+a", "everyone allow read", file]], ["/usr/bin/xattr", ["-w", "user.corvus.test", "kept value", file]]] as const) {
    const done = spawnSync(tool, args, { encoding: "utf-8" })
    if (done.status !== 0) throw new Error(`${tool} failed: ${done.stderr}`)
  }
}

/** Inode, owner, group, mode and link count of a file, with its access-control entries and extended attributes where the platform lists them. */
export function attributesOf(file: string): string {
  const stat = lstatSync(file, { bigint: true })
  const listing = ATTRIBUTE_TOOLS ? spawnSync("/bin/ls", ["-lde@", file], { encoding: "utf-8" }).stdout.split("\n").slice(1).join("\n") : ""
  const value = ATTRIBUTE_TOOLS ? spawnSync("/usr/bin/xattr", ["-p", "user.corvus.test", file], { encoding: "utf-8" }).stdout : ""
  return [stat.ino, stat.uid, stat.gid, stat.mode.toString(8), stat.nlink, listing, value].join(" ")
}

export const MUTATING_CALLS = ["openSync", "writeSync", "fsyncSync", "ftruncateSync", "closeSync", "renameSync", "unlinkSync", "mkdirSync", "rmdirSync"] as const

export interface MutatingCall { at: number; method: string; path: string }
export interface KilledRun extends Result { readonly signal: string | null; readonly killed: boolean; readonly calls: MutatingCall[] }

/** Run a staged installer that sends itself SIGKILL at its Nth mutating filesystem call, or at the first call of a named method; point 0 only records the calls. */
export function runKilledAtCall(sandbox: Sandbox, args: readonly string[], point: number | typeof MUTATING_CALLS[number] = 0, timing: "before" | "after" = "before"): KilledRun {
  return runInstrumented(sandbox, args, point, timing, "process.kill(process.pid, 'SIGKILL')")
}

/** Run a staged installer whose Nth mutating filesystem call fails with an input/output error instead of running. */
export function runFailingAtCall(sandbox: Sandbox, args: readonly string[], point: number): KilledRun {
  return runInstrumented(sandbox, args, point, "before", "throw Object.assign(new Error('injected failure'), { code: 'EIO' })")
}

function runInstrumented(sandbox: Sandbox, args: readonly string[], point: number | string, timing: "before" | "after", effect: string): KilledRun {
  assertIsolatedAncestors(sandbox)
  const staged = join(sandbox.root, "installer")
  const cli = existsSync(staged) ? join(staged, "bin/cli.mjs") : stageInstaller(sandbox, { corpus: args.includes("--migrate") })
  const trace = join(staged, "mutations.json")
  const output = join(staged, "output")
  rmSync(trace, { force: true })
  writeFixture(join(staged, "bin/fs-facade.mjs"), `${readRaw(join(dirname(CLI), "fs-facade.mjs"))}
const calls = [];
const point = ${JSON.stringify(point)};
for (const method of ${JSON.stringify(MUTATING_CALLS)}) {
  const real = fsFacade[method];
  fsFacade[method] = (...args) => {
    const at = calls.push({ at: calls.length + 1, method, path: String(args[0]) });
    fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(calls));
    const hit = at === point || (method === point && calls.filter(call => call.method === method).length === 1);
    if (hit && ${JSON.stringify(timing)} === 'before') { ${effect}; }
    try { return real(...args); } finally { if (hit && ${JSON.stringify(timing)} === 'after') { ${effect}; } }
  };
}
`)
  const fd = openSync(output, "w")
  try {
    const result = spawnSync(NODE, [cli, ...args], { cwd: sandbox.cwd, env: sandbox.env, stdio: ["ignore", fd, fd] })
    if (result.error !== undefined) throw result.error
    return { status: result.status, signal: result.signal, killed: result.signal === "SIGKILL", output: readRaw(output),
      calls: existsSync(trace) ? JSON.parse(readRaw(trace)) as MutatingCall[] : [] }
  } finally { closeSync(fd) }
}

/** Snapshot everything in the sandbox except the staged installer copy. */
export function stateOf(sandbox: Sandbox): Record<string, string> {
  return Object.fromEntries(Object.entries(snapshot(sandbox)).filter(([name]) => name !== "installer" && !name.startsWith(`installer${sep}`)))
}

/** Kill a two-document update at every mutating call, then preview and rerun it from the files as found. */
export function* killedCommitCases(operation: "install" | "uninstall") {
  const args = operation === "install" ? [] : ["--uninstall", "--force"]
  const planned = operation === "install" ? COMMIT_INSTALLED : COMMIT_UNINSTALLED
  const prepare = () => {
    const sandbox = createSandbox({ xdg: true })
    const files = [configFile(sandbox), configFile(sandbox, "opencode.jsonc")]
    files.forEach((file, position) => writeFixture(file, COMMIT_ORIGINAL[position]!))
    return { sandbox, files, before: stateOf(sandbox) }
  }
  const control = prepare()
  const uninterrupted = runKilledAtCall(control.sandbox, args)
  const finished = stateOf(control.sandbox)
  for (const timing of ["before", "after"] as const) {
    for (let point = 1; point <= uninterrupted.calls.length; point++) {
      const row = prepare()
      const killed = runKilledAtCall(row.sandbox, args, point, timing)
      const interrupted = stateOf(row.sandbox)
      const bytes = row.files.map(readRaw)
      const backups = row.files.map(backupOf).filter(file => existsSync(file))
      const preview = run(row.sandbox, [...args, "--dry-run"])
      const afterPreview = stateOf(row.sandbox)
      const normal = run(row.sandbox, args)
      yield { ...row, killed, uninterrupted, planned, point, timing, bytes, backups, interrupted, preview, afterPreview, normal, finished }
    }
  }
}
