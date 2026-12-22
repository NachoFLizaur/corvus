import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createPrExecutor } from "../../review-pr"
import { withLocalEnvironment } from "./review-local-states"
import { commitFiles, createFixtureRepository, hostileEnvironment, installHostileConfig, withTemporaryDirectory, type FixtureRepository } from "./review-repo-preservation"

type Entry = { path: string; mode?: string; content?: string | Buffer; oid?: string }

function tree(repo: FixtureRepository, entries: Entry[]): string {
  const directories = new Map<string, Entry[]>(), files: Entry[] = []
  for (const entry of entries) {
    const separator = entry.path.indexOf("/")
    if (separator < 0) files.push(entry)
    else {
      const name = entry.path.slice(0, separator), children = directories.get(name) ?? []
      children.push({ ...entry, path: entry.path.slice(separator + 1) })
      directories.set(name, children)
    }
  }
  const rows = files.map(entry => {
    const mode = entry.mode ?? "100644", oid = entry.oid ?? repo.git(["hash-object", "-w", "--stdin"], { input: entry.content ?? "" }).toString().trim()
    return `${mode} ${mode === "160000" ? "commit" : "blob"} ${oid}\t${entry.path}\0`
  })
  for (const [name, children] of directories) rows.push(`040000 tree ${tree(repo, children)}\t${name}\0`)
  return repo.git(["mktree", "-z"], { input: rows.join("") }).toString().trim()
}

function commit(repo: FixtureRepository, tree: string, parents: string[], message: string): string {
  return repo.git(["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent])], { input: `${message}\n` }).toString().trim()
}

export const LITERAL_PATHS = ["with space.txt", "with\ttab.txt", "with\nnewline.txt", 'with"quote.txt', "unicode-é.txt", "literal#1.txt", "literal*.txt", "-leading.txt", "with\\slash.txt"]

export function createEvidenceTrees(): { repo: FixtureRepository; base: string; head: string; oldTree: string; newTree: string } {
  const repo = createFixtureRepository({ initialCommit: false })
  try {
    const seedTree = tree(repo, [{ path: "seed.txt", content: "seed\n" }]), seed = commit(repo, seedTree, [], "Seed")
    const left = commit(repo, seedTree, [seed], "Left"), right = commit(repo, seedTree, [seed], "Right")
    const renamed = Array.from({ length: 20 }, (_, n) => `rename content ${n}\n`).join("")
    const common: Entry[] = [{ path: ".gitattributes", content: "* -diff filter=preservation\n" }, { path: "empty-existing.txt", content: "" }]
    const oldTree = tree(repo, [...common,
      { path: "deleted.txt", content: "deleted\n" }, { path: "modified.txt", content: "before\nshared\n" },
      { path: "old-name.txt", content: "pure rename\n" }, { path: "edited-old.txt", content: renamed },
      { path: "mode.txt", content: "executable\n" }, { path: "link-change", mode: "120000", content: "old-target" },
      { path: "file-to-link", content: "regular\n" }, { path: "link-to-file", mode: "120000", content: "target" },
      { path: "gitlink-change", mode: "160000", oid: seed }, { path: "binary.dat", content: Buffer.from([0, 1, 2, 3]) },
      { path: "no-newline.txt", content: "before" },
      { path: ".corvus/reviews/state.json", content: "before\n" }, { path: ".corvus/moved.txt", content: "state export\n" },
    ])
    const newTree = tree(repo, [...common,
      { path: "added.txt", content: "added\n" }, { path: "modified.txt", content: "after\nshared\n" },
      { path: "new-name.txt", content: "pure rename\n" }, { path: "edited-new.txt", content: renamed.replace("content 10\n", "changed 10\n") },
      { path: "mode.txt", mode: "100755", content: "executable\n" },
      { path: "link-add", mode: "120000", content: "target" }, { path: "link-change", mode: "120000", content: "new-target" },
      { path: "file-to-link", mode: "120000", content: "target" }, { path: "link-to-file", content: "regular again\n" },
      { path: "gitlink-add", mode: "160000", oid: right }, { path: "gitlink-change", mode: "160000", oid: left },
      { path: "binary.dat", content: Buffer.from([0, 9, 8, 7]) }, { path: "no-newline.txt", content: "after" },
      { path: "empty-added.txt", content: "" }, { path: ".corvus/reviews/state.json", content: "after\n" },
      { path: "state-export.txt", content: "state export\n" }, ...LITERAL_PATHS.map(path => ({ path, content: `literal ${JSON.stringify(path)}\n` })),
    ])
    const base = commit(repo, oldTree, [left, right], "Merged left"), head = commit(repo, newTree, [right, left], "Merged right")
    repo.git(["update-ref", "refs/heads/main", head])
    repo.git(["read-tree", head])
    writeFileSync(join(repo.root, "modified.txt"), "dirty disk content\n")
    return { repo, base, head, oldTree, newTree }
  } catch (error) { repo.cleanup(); throw error }
}

export function makeEvidenceSourceHostile(repo: FixtureRepository): NodeJS.ProcessEnv {
  installHostileConfig(repo)
  mkdirSync(join(repo.root, ".git", "info"), { recursive: true })
  writeFileSync(join(repo.root, ".git", "info", "attributes"), "* -diff filter=preservation\n")
  for (const [name, value] of [
    ["core.quotePath", "false"], ["core.bigFileThreshold", "1"], ["diff.suppressBlankEmpty", "true"],
    ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.algorithm", "histogram"],
    ["diff.indentHeuristic", "false"], ["diff.renameLimit", "1"], ["diff.renames", "false"],
  ]) repo.git(["config", "--local", name, value])
  return hostileEnvironment(repo)
}

export function createBoundaryRenameTrees(): { repo: FixtureRepository; base: string; head: string; content: Record<string, string> } {
  const content = Object.fromEntries(["pure", "edited", "incoming", "ordinary"].map(name => [name, Array.from({ length: 30 }, (_, line) => `${name} content ${line}\n`).join("")]))
  const repo = createFixtureRepository({ files: {
    ".corvus/pure.txt": content.pure, ".corvus/edited.txt": content.edited,
    "src/incoming.ts": content.incoming, "old-name.txt": content.ordinary,
  } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    const head = commitFiles(repo, {
      ".corvus/pure.txt": null, "src/pure.ts": content.pure,
      ".corvus/edited.txt": null, "src/edited.ts": content.edited.replace("content 10\n", "changed 10\n"),
      "src/incoming.ts": null, ".corvus/incoming.txt": content.incoming,
      "old-name.txt": null, "new-name.txt": content.ordinary,
    })
    return { repo, base, head, content }
  } catch (error) { repo.cleanup(); throw error }
}

export type EvidenceCall = (input: Record<string, unknown>) => Promise<any>
export type CapturedRepository = { repo: FixtureRepository; base: string; head: string; capture: string; call: EvidenceCall; directory: string }

/** Captures the pull request range `base..HEAD` from local objects alone; any API request fails. The repository is removed afterwards. */
export async function withCapturedRepository(repo: FixtureRepository, base: string, verify: (captured: CapturedRepository) => Promise<void>): Promise<void> {
  try {
    const head = repo.git(["rev-parse", "HEAD"]).toString().trim()
    repo.git(["remote", "add", "origin", "https://github.com/example/project.git"])
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: directory }, async () => {
      const executor = createPrExecutor({ stateDirectory: repo.root, cwd: repo.root, exec: async () => ({ code: 1, stdout: "", stderr: "HTTP 404" }) })
      const call: EvidenceCall = async input => JSON.parse(await executor(input))
      const captured = await call({ op: "capture", owner: "example", name: "project", pr: 1, runId: "captured", head_sha: head, base_sha: base })
      if (captured.source !== "git-objects") throw new Error(`Expected captured objects: ${captured.reason}`)
      await verify({ repo, base, head, capture: captured.capture, call, directory })
    }))
  } finally { repo.cleanup() }
}
