import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

/**
 * INSTALLER — `bin/cli.mjs --migrate`, the manual-install cleanup path.
 *
 * The migration flow deletes files from the user's OpenCode config directory and
 * then writes a plugin entry. The properties pinned here are the destructive ones:
 * the inventory covers the complete packaged corpus (18 agents, 4 commands, 19
 * skills), `--dry-run` never writes in either host mode (including when there is
 * nothing to remove), and unrelated files, directories, and AGENTS.md files
 * survive. Parent directories are removed only when empty.
 *
 * HERMETIC BY CONSTRUCTION. Every run is `node bin/cli.mjs` in a child process
 * whose environment is REPLACED: `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, and
 * `PATH` all point inside a fresh `mkdtemp` directory, and `cwd` is a temp
 * directory too. `os.homedir()` honours `$HOME` on POSIX, so the v1 config dir
 * resolves inside the sandbox as well.
 */

const ROOT = resolve(import.meta.dir, "../..")
const CLI = resolve(ROOT, "bin", "cli.mjs")
const NODE = Bun.which("node") ?? process.execPath

const AGENTS = [
  "code-explorer.md",
  "code-implementer.md",
  "code-quality.md",
  "corvus-auto.md",
  "corvus-review-auto.md",
  "corvus-review-light.md",
  "corvus-review.md",
  "corvus.md",
  "plan-reviewer.md",
  "pr-code-reviewer.md",
  "pr-comment-writer.md",
  "pr-context-gatherer.md",
  "pr-light-reviewer.md",
  "requirements-analyst.md",
  "researcher.md",
  "security-reviewer.md",
  "task-planner.md",
  "ux-dx-quality.md",
] as const

const COMMANDS = ["cleanup-subagents.md", "git-commit.md", "readme.md", "summary.md"] as const

const SKILLS = [
  "corvus-extras",
  "corvus-phase-0",
  "corvus-phase-1",
  "corvus-phase-2",
  "corvus-phase-4",
  "corvus-phase-5",
  "corvus-phase-6",
  "corvus-phase-7",
  "corvus-review-extras",
  "corvus-review-light",
  "corvus-review-r0",
  "corvus-review-r1",
  "corvus-review-r2",
  "corvus-review-r3",
  "corvus-review-r4",
  "corvus-review-r5",
  "deep-research",
  "frontend-design",
  "web-search",
] as const

const CORVUS_AGENTS_MD = readFileSync(resolve(ROOT, "AGENTS.md"), "utf-8")

interface Sandbox {
  readonly root: string
  readonly cwd: string
  readonly configDir: string
  readonly env: Record<string, string>
}

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createSandbox(options: { readonly xdg: boolean }): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "corvus-cli-migrate-"))
  roots.push(root)

  const home = join(root, "home")
  const cwd = join(root, "work")
  const xdgConfig = join(root, "xdg-config")
  const configDir = options.xdg ? join(xdgConfig, "opencode") : join(home, ".config", "opencode")

  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  mkdirSync(configDir, { recursive: true })

  return {
    root,
    cwd,
    configDir,
    env: {
      HOME: home,
      PATH: dirname(NODE),
      XDG_CACHE_HOME: join(root, "cache"),
      ...(options.xdg ? { XDG_CONFIG_HOME: xdgConfig } : {}),
    },
  }
}

interface Result {
  readonly status: number | null
  readonly output: string
}

function run(sandbox: Sandbox, args: readonly string[]): Result {
  const result = spawnSync(NODE, [CLI, ...args], {
    cwd: sandbox.cwd,
    env: sandbox.env,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  })

  if (result.error !== undefined) throw result.error

  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function seedCorpus(sandbox: Sandbox): void {
  for (const agent of AGENTS) write(join(sandbox.configDir, "agent", agent), `# ${agent}\n`)
  for (const command of COMMANDS) write(join(sandbox.configDir, "command", command), `# ${command}\n`)
  for (const skill of SKILLS) write(join(sandbox.configDir, "skill", skill, "SKILL.md"), `# ${skill}\n`)
}

const v1Target = (sandbox: Sandbox): string => join(sandbox.cwd, ".opencode", "opencode.jsonc")
const v2Target = (sandbox: Sandbox): string => join(sandbox.configDir, "opencode.json")

describe("cli --migrate inventory", () => {
  test("matches the packaged 18-agent, 4-command, 19-skill corpus", () => {
    const packagedAgents = readdirSync(resolve(ROOT, "agent")).filter((name) => name.endsWith(".md")).sort()
    const packagedCommands = readdirSync(resolve(ROOT, "command")).filter((name) => name.endsWith(".md")).sort()
    const packagedSkills = readdirSync(resolve(ROOT, "skill"))
      .filter((name) => statSync(resolve(ROOT, "skill", name)).isDirectory())
      .sort()

    expect(AGENTS).toHaveLength(18)
    expect(COMMANDS).toHaveLength(4)
    expect(SKILLS).toHaveLength(19)
    expect(packagedAgents).toEqual([...AGENTS].sort())
    expect(packagedCommands).toEqual([...COMMANDS].sort())
    expect(packagedSkills).toEqual([...SKILLS].sort())
  })
})

describe("cli --migrate --dry-run", () => {
  test("v1 previews the complete inventory and writes nothing", () => {
    const sandbox = createSandbox({ xdg: false })
    seedCorpus(sandbox)
    write(join(sandbox.configDir, "AGENTS.md"), CORVUS_AGENTS_MD)

    const result = run(sandbox, ["--migrate", "--dry-run"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Files to remove: 23")
    expect(result.output).toContain("Directories to remove: 19")
    expect(result.output).toContain("Total: 42 item(s) to remove")
    for (const agent of AGENTS) expect(result.output).toContain(`agent/${agent}`)
    for (const command of COMMANDS) expect(result.output).toContain(`command/${command}`)
    for (const skill of SKILLS) expect(result.output).toContain(`skill/${skill}/`)
    expect(result.output).toContain("Would add")
    expect(result.output).toContain("Dry run complete. No files were changed.")

    for (const agent of AGENTS) expect(existsSync(join(sandbox.configDir, "agent", agent))).toBe(true)
    for (const command of COMMANDS) expect(existsSync(join(sandbox.configDir, "command", command))).toBe(true)
    for (const skill of SKILLS) expect(existsSync(join(sandbox.configDir, "skill", skill, "SKILL.md"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "AGENTS.md"))).toBe(true)
    expect(existsSync(v1Target(sandbox))).toBe(false)
  })

  test("v2 previews the complete inventory and writes nothing", () => {
    const sandbox = createSandbox({ xdg: true })
    seedCorpus(sandbox)
    write(join(sandbox.configDir, "AGENTS.md"), CORVUS_AGENTS_MD)

    const result = run(sandbox, ["--v2", "--migrate", "--dry-run"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Files to remove: 23")
    expect(result.output).toContain("Directories to remove: 19")
    expect(result.output).toContain("Total: 42 item(s) to remove")
    for (const agent of AGENTS) expect(result.output).toContain(`agent/${agent}`)
    for (const command of COMMANDS) expect(result.output).toContain(`command/${command}`)
    for (const skill of SKILLS) expect(result.output).toContain(`skill/${skill}/`)
    expect(result.output).toContain("Would add")
    expect(result.output).toContain("Dry run complete. No files were changed.")

    for (const agent of AGENTS) expect(existsSync(join(sandbox.configDir, "agent", agent))).toBe(true)
    for (const skill of SKILLS) expect(existsSync(join(sandbox.configDir, "skill", skill, "SKILL.md"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "AGENTS.md"))).toBe(true)
    expect(existsSync(v2Target(sandbox))).toBe(false)
  })

  test("v1 with zero items does not write config", () => {
    const sandbox = createSandbox({ xdg: false })

    const result = run(sandbox, ["--migrate", "--dry-run"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("No manual corvus files found")
    expect(result.output).toContain("Would add")
    expect(result.output).toContain("Dry run complete. No files were changed.")
    expect(existsSync(v1Target(sandbox))).toBe(false)
  })

  test("v2 with zero items does not write config", () => {
    const sandbox = createSandbox({ xdg: true })

    const result = run(sandbox, ["--v2", "--migrate", "--dry-run"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("No manual corvus files found")
    expect(result.output).toContain("Would add")
    expect(result.output).toContain("Dry run complete. No files were changed.")
    expect(existsSync(v2Target(sandbox))).toBe(false)
  })
})

describe("cli --migrate cleanup", () => {
  test("v1 removes corvus files and preserves unrelated files and directories", () => {
    const sandbox = createSandbox({ xdg: false })
    write(join(sandbox.configDir, "agent", "corvus.md"), "# corvus\n")
    write(join(sandbox.configDir, "agent", "my-agent.md"), "# mine\n")
    write(join(sandbox.configDir, "command", "summary.md"), "# summary\n")
    write(join(sandbox.configDir, "command", "my-command.md"), "# mine\n")
    write(join(sandbox.configDir, "skill", "corvus-phase-0", "SKILL.md"), "# phase 0\n")
    write(join(sandbox.configDir, "skill", "corvus-phase-0", "reference", "nested.md"), "# nested\n")
    write(join(sandbox.configDir, "skill", "my-skill", "SKILL.md"), "# mine\n")
    write(join(sandbox.configDir, "skill", "notes.txt"), "keep\n")
    write(join(sandbox.configDir, "AGENTS.md"), CORVUS_AGENTS_MD)
    write(join(sandbox.configDir, "notes.txt"), "keep\n")

    const result = run(sandbox, ["--migrate", "--force"])

    expect(result.status).toBe(0)
    expect(existsSync(join(sandbox.configDir, "agent", "corvus.md"))).toBe(false)
    expect(existsSync(join(sandbox.configDir, "command", "summary.md"))).toBe(false)
    expect(existsSync(join(sandbox.configDir, "skill", "corvus-phase-0"))).toBe(false)
    expect(existsSync(join(sandbox.configDir, "AGENTS.md"))).toBe(false)

    expect(existsSync(join(sandbox.configDir, "agent", "my-agent.md"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "command", "my-command.md"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "skill", "my-skill", "SKILL.md"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "skill", "notes.txt"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "notes.txt"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "agent"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "command"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "skill"))).toBe(true)

    expect(JSON.parse(readFileSync(v1Target(sandbox), "utf-8"))).toEqual({ plugin: ["corvus-ai@latest"] })
  })

  test("v1 removes empty parent directories and preserves an unrelated AGENTS.md", () => {
    const sandbox = createSandbox({ xdg: false })
    write(join(sandbox.configDir, "agent", "corvus.md"), "# corvus\n")
    write(join(sandbox.configDir, "command", "summary.md"), "# summary\n")
    write(join(sandbox.configDir, "skill", "corvus-phase-0", "SKILL.md"), "# phase 0\n")
    const unrelatedAgentsMd = "# Project Agents\n\nThis repository uses Corvus for planning.\n"
    write(join(sandbox.configDir, "AGENTS.md"), unrelatedAgentsMd)

    const result = run(sandbox, ["--migrate", "--force"])

    expect(result.status).toBe(0)
    expect(existsSync(join(sandbox.configDir, "agent"))).toBe(false)
    expect(existsSync(join(sandbox.configDir, "command"))).toBe(false)
    expect(existsSync(join(sandbox.configDir, "skill"))).toBe(false)
    expect(result.output).toContain("Cleaned up empty directory: agent/")
    expect(result.output).toContain("Cleaned up empty directory: command/")
    expect(result.output).toContain("Cleaned up empty directory: skill/")
    expect(readFileSync(join(sandbox.configDir, "AGENTS.md"), "utf-8")).toBe(unrelatedAgentsMd)
  })

  test("v2 removes corvus-owned AGENTS.md and preserves unrelated files", () => {
    const sandbox = createSandbox({ xdg: true })
    write(join(sandbox.configDir, "AGENTS.md"), CORVUS_AGENTS_MD)
    write(join(sandbox.configDir, "agent", "corvus.md"), "# corvus\n")
    write(join(sandbox.configDir, "agent", "my-agent.md"), "# mine\n")
    write(join(sandbox.configDir, "skill", "corvus-phase-0", "SKILL.md"), "# phase 0\n")
    write(join(sandbox.configDir, "skill", "my-skill", "SKILL.md"), "# mine\n")

    const result = run(sandbox, ["--v2", "--migrate", "--force"])

    expect(result.status).toBe(0)
    expect(existsSync(join(sandbox.configDir, "AGENTS.md"))).toBe(false)
    expect(existsSync(join(sandbox.configDir, "agent", "corvus.md"))).toBe(false)
    expect(existsSync(join(sandbox.configDir, "skill", "corvus-phase-0"))).toBe(false)
    expect(existsSync(join(sandbox.configDir, "agent", "my-agent.md"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "skill", "my-skill", "SKILL.md"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "agent"))).toBe(true)
    expect(existsSync(join(sandbox.configDir, "skill"))).toBe(true)

    const data = JSON.parse(readFileSync(v2Target(sandbox), "utf-8")) as { plugins?: string[] }
    expect(data.plugins).toHaveLength(1)
    expect(data.plugins?.[0]).toMatch(/^corvus-ai@/)
  })
})
