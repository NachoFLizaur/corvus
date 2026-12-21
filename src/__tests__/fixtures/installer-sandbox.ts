import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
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

export function runKilled(sandbox: Sandbox, args: readonly string[], delay: number): Promise<Result & { signal: string | null }> {
  assertIsolatedAncestors(sandbox)
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [CLI, ...args], { cwd: sandbox.cwd, env: sandbox.env, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    const timeout = setTimeout(() => child.kill("SIGKILL"), delay)
    child.stdout.on("data", data => { output += data.toString() })
    child.stderr.on("data", data => { output += data.toString() })
    child.on("error", error => { clearTimeout(timeout); reject(error) })
    child.on("close", (status, signal) => { clearTimeout(timeout); resolve({ status, signal, output }) })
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

export function stageInstaller(sandbox: Sandbox): string {
  const root = join(sandbox.root, "installer")
  const cli = join(root, "bin/cli.mjs")
  cpSync(dirname(CLI), dirname(cli), { recursive: true })
  mkdirSync(join(root, "node_modules"))
  symlinkSync(join(ROOT, "node_modules/jsonc-parser"), join(root, "node_modules/jsonc-parser"))
  writeFixture(join(root, "package.json"), JSON.stringify({ name: "corvus-ai", version: packageJson.version }))
  return cli
}

export async function seedInterruptedMigration(sandbox: Sandbox, decision = "not-committed"): Promise<string> {
  const load = (name: string) => import(pathToFileURL(join(ROOT, "bin", name)).href)
  const { fsFacade } = await load("fs-facade.mjs")
  const { scanManualInstall, selectManualInstallItems } = await load("manual-install.mjs")
  const { stageAndCommit } = await load("migration-transaction.mjs")
  const { commitReplacements } = await load("config-commit.mjs")
  const { readDocument } = await load("config-document.mjs")
  const { planInstall } = await load("plugin-effects.mjs")
  if (!existsSync(configFile(sandbox))) seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
  if (decision === "interrupted") seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}', "opencode.jsonc")
  const observations = ["opencode.json", "opencode.jsonc"].map(name => {
    const path = configFile(sandbox, name)
    const bytes = existsSync(path) ? readFileSync(path) : null
    return { path, physicalId: path, bytes, scope: "global", document: readDocument(bytes?.toString() ?? null, { env: sandbox.env }) }
  })
  const plan = planInstall(observations, ENTRY, { env: sandbox.env })
  const replacements = plan.changes.map((change: { path: string; next: string }) => ({
    path: change.path, expected: observations.find(item => item.path === change.path)!.bytes, next: Buffer.from(change.next),
  }))
  const staging = join(sandbox.configDir, ".corvus-ai-migration")
  const items = selectManualInstallItems(scanManualInstall({ configDir: sandbox.configDir }))
  const fs = new Proxy(fsFacade, { get(target, key: string) {
    if (key === "renameSync") return (from: string, to: string) => {
      if (from.startsWith(join(staging, "item-"))) throw Object.assign(new Error("interrupted"), { code: "EACCES" })
      if (decision === "some-items" && from === items[1]?.path) throw Object.assign(new Error("interrupted"), { code: "EACCES" })
      return target.renameSync(from, to)
    }
    if (key === "unlinkSync" && decision === "committed") return (path: string) => {
      if (path.startsWith(join(staging, "item-"))) throw Object.assign(new Error("interrupted"), { code: "EACCES" })
      return target.unlinkSync(path)
    }
    return target[key]
  } })
  let calls = 0
  stageAndCommit({ configDir: sandbox.configDir, items, replacements, fs,
    commit: (requests: unknown[], options: unknown) => {
      if (decision === "committed") return commitReplacements(requests, options)
      if (decision === "interrupted" && ++calls === 1) commitReplacements(requests.slice(0, 1), options)
      return { committed: false }
    },
  })
  return staging
}

export const COMMIT_RECORD = ".corvus-ai-commit.json"
export const COMMIT_ORIGINAL = ['{"plugins":["corvus-ai@0.11.2"],"note":"one"}', '{"plugins":["corvus-ai@0.11.2"],"note":"two"}'] as const
export const COMMIT_INSTALLED = [`{"plugins":["${ENTRY}"],"note":"one"}`, '{"note":"two"}'] as const
export const COMMIT_UNINSTALLED = ['{"note":"one"}', '{"note":"two"}'] as const

export function seedCommitRecord(sandbox: Sandbox, original: readonly string[], planned: readonly string[]): string {
  const digest = (text: string): string => createHash("sha256").update(text).digest("hex")
  const record = join(sandbox.configDir, COMMIT_RECORD)
  writeFixture(record, JSON.stringify({ version: 1, documents: ["opencode.json", "opencode.jsonc"].map((referent, index) => ({
    referent, existed: true, originalSha256: digest(original[index]!), plannedSha256: digest(planned[index]!),
  })) }))
  return record
}

export async function* interruptedCommitCases(operation: "install" | "uninstall") {
  const args = operation === "install" ? [] : ["--uninstall", "--force"]
  const original = COMMIT_ORIGINAL
  const planned = operation === "install" ? COMMIT_INSTALLED : COMMIT_UNINSTALLED
  let mixed = false
  for (let index = 0; index < 61; index++) {
    const deterministic = index === 60
    if (deterministic && mixed) break
    const sandbox = createSandbox({ xdg: true })
    const files = [configFile(sandbox), configFile(sandbox, "opencode.jsonc")]
    files.forEach((file, position) => writeFixture(file, original[position]!))
    const before = snapshot(sandbox)
    if (deterministic) {
      const load = (name: string) => import(pathToFileURL(join(ROOT, "bin", name)).href)
      const { fsFacade } = await load("fs-facade.mjs")
      const { commitReplacements } = await load("config-commit.mjs")
      const interruption = new Error("interrupted")
      const fs = new Proxy(fsFacade, { get(target, key: string) {
        if (key === "renameSync") return (from: string, to: string) => {
          if (to === files[1]) throw interruption
          return target.renameSync(from, to)
        }
        return target[key]
      } })
      let recorded: Record<string, string> | undefined
      const observing = new Proxy(fs, { get(target, key: string) {
        if (key === "renameSync") return (from: string, to: string) => {
          const result = target.renameSync(from, to)
          if (to === files[0] && !recorded) recorded = snapshot(sandbox)
          return result
        }
        return target[key]
      } })
      commitReplacements(files.map((path, position) => ({ path, expected: Buffer.from(original[position]!), next: Buffer.from(planned[position]!) })), { fs: observing, record: join(sandbox.configDir, COMMIT_RECORD) })
      if (!recorded) throw new Error("multi-document interruption state was not captured")
      for (const file of readdirSync(sandbox.configDir)) rmSync(join(sandbox.configDir, file), { recursive: true, force: true })
      for (const [name, value] of Object.entries(recorded)) {
        if (name.startsWith(relativeConfig(sandbox)) && value.startsWith("file:")) writeFixture(join(sandbox.root, name), Buffer.from(value.slice(5), "base64").toString())
      }
    } else await runKilled(sandbox, args, 15 + Math.floor(Math.random() * 130))
    const bytes = files.map(readRaw)
    const state = bytes.every((text, position) => text === original[position]) ? "not-applied"
      : bytes.every((text, position) => text === planned[position]) ? "completed" : "mixed"
    mixed ||= state === "mixed"
    const interrupted = snapshot(sandbox)
    const preview = run(sandbox, [...args, "--dry-run"])
    const afterPreview = snapshot(sandbox)
    const normal = run(sandbox, args)
    yield { sandbox, files, before, original, planned, bytes, state, deterministic, interrupted, preview, afterPreview, normal }
  }
}

function relativeConfig(sandbox: Sandbox): string {
  return sandbox.configDir.slice(sandbox.root.length + 1) + sep
}

export interface MigrationCall { at: number; method: string; path: string }

export function migrationCrashFixture(point = 0, timing = "before") {
  const sandbox = createSandbox({ xdg: true })
  const checkout = fakeCheckout(sandbox)
  for (const [location, kind] of [["agent", "agent"], ["command", "command"], ["skills", "skill"]]) symlinkSync(join(checkout, kind!), join(sandbox.configDir, location!))
  for (const name of ["corvus-phase-4", "corvus-phase-7"]) {
    mkdirSync(join(sandbox.configDir, "skill"), { recursive: true })
    cpSync(join(ROOT, "skill", name), join(sandbox.configDir, "skill", name), { recursive: true })
  }
  seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
  seed(sandbox, '{"plugins":["corvus-ai@0.11.2"],"note":"keep"}', "opencode.jsonc")
  const user = join(sandbox.configDir, "skill/user/SKILL.md")
  writeFixture(user, "personal skill\n")
  writeFixture(join(sandbox.configDir, "AGENTS.md"), "personal instructions\n")
  const script = join(sandbox.root, "transaction.mjs")
  const traceFile = join(sandbox.root, "mutations.json")
  const url = (name: string) => JSON.stringify(pathToFileURL(join(ROOT, "bin", name)).href)
  writeFixture(script, `import fs from 'node:fs';
import path from 'node:path';
import {fsFacade} from ${url("fs-facade.mjs")};
import {scanManualInstall,selectManualInstallItems,verifyManualInstallItem} from ${url("manual-install.mjs")};
import {stageAndCommit} from ${url("migration-transaction.mjs")};
import {readDocument} from ${url("config-document.mjs")};
import {planInstall} from ${url("plugin-effects.mjs")};
const configDir=${JSON.stringify(sandbox.configDir)}, traceFile=${JSON.stringify(traceFile)};
const observations=['opencode.json','opencode.jsonc'].map(name=>{const file=path.join(configDir,name),bytes=fs.readFileSync(file);return {path:file,physicalId:file,scope:'global',bytes,document:readDocument(bytes.toString())};});
const plan=planInstall(observations,${JSON.stringify(ENTRY)});
const replacements=plan.changes.map(change=>({path:change.path,expected:observations.find(item=>item.path===change.path).bytes,next:Buffer.from(change.next)}));
const items=selectManualInstallItems(scanManualInstall({configDir}));
const mutators=new Set(['openSync','writeSync','fsyncSync','fchmodSync','closeSync','renameSync','linkSync','unlinkSync','mkdirSync','rmdirSync']);
const calls=[];let count=0;
const injected=new Proxy(fsFacade,{get(target,method){return (...args)=>{
  if(!mutators.has(method))return target[method](...args);
  const at=++count;calls.push({at,method,path:String(args[0])});fs.writeFileSync(traceFile,JSON.stringify(calls));
  if(at===${point}&&${JSON.stringify(timing)}==='before')process.kill(process.pid,'SIGKILL');
  try{return target[method](...args);}finally{if(at===${point}&&${JSON.stringify(timing)}==='after')process.kill(process.pid,'SIGKILL');}
};}});
const result=stageAndCommit({configDir,items,replacements,verify:verifyManualInstallItem,fs:injected});
if(result.outcome!=='committed'||result.leftovers.length)process.exitCode=1;
`)
  const before = snapshot(sandbox)
  const result = run(sandbox, [], script)
  const calls = JSON.parse(readRaw(traceFile)) as MigrationCall[]
  return { sandbox, checkout, user, before, result, calls, staging: join(sandbox.configDir, ".corvus-ai-migration") }
}
