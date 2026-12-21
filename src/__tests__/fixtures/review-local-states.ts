import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { commitFiles, createFixtureRepository, hostileEnvironment, type FixtureRepository } from "./review-repo-preservation"

export const LOCAL_STATES = ["clean", "staged-original-disk", "unstaged", "staged-and-disk", "untracked", "ignored", "global-ignore", "deleted", "executable", "symlink", "fifo", "nested", "submodule", "intent-to-add", "assume-unchanged", "crlf-attributes", "crlf-config", "filter", "hostile", "concurrent", "unmerged", "split", "sparse", "sparse-index", "review-state", "planning-record", "committed-review-state"] as const
export const COMMITTED_REVIEW_PATHS = [".corvus/reviews/pr1/review.md", ".corvus/tasks/feature/reviews/pr2/review.md"] as const
export type LocalState = typeof LOCAL_STATES[number]
export type LocalStateFixture = { repo: FixtureRepository; env: NodeJS.ProcessEnv; cleanup(): void; concurrentPath?: string }

export function createLocalState(state: LocalState): LocalStateFixture {
  const repo = createFixtureRepository({ files: { "file.txt": "A\n", "inside/a.txt": "inside\n", "outside/b.txt": "outside\n" } })
  const parent = dirname(repo.root), home = join(parent, "home")
  fs.mkdirSync(home)
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(parent, "cache") }
  const path = (name: string) => join(repo.root, name)
  let extra: FixtureRepository | undefined
  const fixture: LocalStateFixture = { repo, env, cleanup() { extra?.cleanup(); repo.cleanup() } }
  try {
    switch (state) {
      case "clean": break
      case "staged-original-disk":
        fs.writeFileSync(path("file.txt"), "B\n"); repo.git(["add", "file.txt"]); fs.writeFileSync(path("file.txt"), "A\n"); break
      case "unstaged": fs.writeFileSync(path("file.txt"), "B\n"); break
      case "staged-and-disk": fs.writeFileSync(path("file.txt"), "B\n"); repo.git(["add", "file.txt"]); break
      case "untracked": fs.writeFileSync(path("new.txt"), "untracked\n"); break
      case "ignored":
        commitFiles(repo, { ".gitignore": "ignored.txt\n" }); fs.writeFileSync(path("ignored.txt"), "not evidence\n");
        fs.mkdirSync(join(repo.root, ".git", "info"), { recursive: true });
        fs.writeFileSync(join(repo.root, ".git", "info", "exclude"), "excluded.txt\n"); fs.writeFileSync(path("excluded.txt"), "not evidence\n"); break
      case "global-ignore":
        fs.mkdirSync(join(home, ".config", "git"), { recursive: true });
        fs.writeFileSync(join(home, ".config", "git", "ignore"), "default-ignored.txt\n");
        fs.writeFileSync(join(home, "custom-ignore"), "global-ignored.txt\n");
        fs.writeFileSync(join(home, ".gitconfig"), `[core]\n excludesFile = ~/custom-ignore\n`);
        fs.writeFileSync(path("global-ignored.txt"), "not evidence\n"); break
      case "deleted": fs.unlinkSync(path("file.txt")); break
      case "executable": repo.git(["config", "core.filemode", "true"]); fs.chmodSync(path("file.txt"), 0o755); break
      case "symlink":
        fs.writeFileSync(join(parent, "outside-target"), "never read\n");
        fs.unlinkSync(path("file.txt")); fs.symlinkSync(join(parent, "outside-target"), path("file.txt"));
        fs.symlinkSync(join(parent, "outside-target"), path("new-link")); break
      case "fifo":
        fs.unlinkSync(path("file.txt"));
        if (spawnSync("mkfifo", [path("file.txt"), path("untracked-pipe")]).status !== 0) throw new Error("Could not create special files"); break
      case "nested":
        fs.mkdirSync(path("nested")); repo.git(["-C", path("nested"), "init", "-b", "main"]);
        fs.writeFileSync(path("nested/content.txt"), "nested bytes\n");
        repo.git(["-C", path("nested"), "add", "."]); repo.git(["-C", path("nested"), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Nested content"]); break
      case "submodule":
        extra = createFixtureRepository(); repo.git(["submodule", "add", extra.root, "sub"]); repo.git(["commit", "-am", "Add submodule"]);
        fs.writeFileSync(path("sub/file.txt"), "committed submodule content\n"); repo.git(["-C", path("sub"), "add", "."]);
        repo.git(["-C", path("sub"), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Move submodule"]);
        fs.writeFileSync(path("sub/file.txt"), "dirty nested content\n"); break
      case "intent-to-add": fs.writeFileSync(path("intent.txt"), "intent\n"); repo.git(["add", "-N", "intent.txt"]); break
      case "assume-unchanged": repo.git(["update-index", "--assume-unchanged", "file.txt"]); fs.writeFileSync(path("file.txt"), "B\n"); break
      case "crlf-attributes": commitFiles(repo, { ".gitattributes": "file.txt text eol=crlf\n" }); fs.writeFileSync(path("file.txt"), "A\r\n"); break
      case "crlf-config": repo.git(["config", "core.autocrlf", "true"]); fs.writeFileSync(path("file.txt"), "A\r\n"); break
      case "filter": case "hostile": Object.assign(env, hostileEnvironment(repo), { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(parent, "cache") }); fs.writeFileSync(path("file.txt"), "B\n"); break
      case "concurrent": fixture.concurrentPath = path("file.txt"); break
      case "unmerged": {
        const oid = repo.git(["rev-parse", "HEAD:file.txt"]).toString().trim()
        repo.git(["update-index", "--index-info"], { input: `0 ${"0".repeat(40)}\tfile.txt\n100644 ${oid} 1\tfile.txt\n100644 ${oid} 2\tfile.txt\n100644 ${oid} 3\tfile.txt\n` }); break
      }
      case "split": repo.git(["update-index", "--split-index"]); fs.writeFileSync(path("file.txt"), "B\n"); break
      case "sparse": case "sparse-index":
        repo.git(["sparse-checkout", "init", "--cone", state === "sparse-index" ? "--sparse-index" : "--no-sparse-index"]); repo.git(["sparse-checkout", "set", "inside"]);
        fs.mkdirSync(path("outside"), { recursive: true }); fs.writeFileSync(path("outside/b.txt"), "present modified sparse bytes\n"); fs.writeFileSync(path("outside/new.txt"), "sparse untracked bytes\n"); break
      case "review-state": fs.mkdirSync(path(".corvus/reviews/local-feature"), { recursive: true }); fs.writeFileSync(path(".corvus/reviews/local-feature/review.json"), "review state\n"); break
      case "planning-record": fs.mkdirSync(path(".corvus/tasks/feature"), { recursive: true }); fs.writeFileSync(path(".corvus/tasks/feature/requirements.md"), "planning record\n"); break
      case "committed-review-state":
        commitFiles(repo, Object.fromEntries(COMMITTED_REVIEW_PATHS.map(name => [name, "base review\n"])), "Save review records")
        repo.git(["switch", "-c", "feature"])
        commitFiles(repo, Object.fromEntries(COMMITTED_REVIEW_PATHS.map(name => [name, "committed review\n"])), "corvus(review-state): save review")
        for (const name of COMMITTED_REVIEW_PATHS) fs.writeFileSync(path(name), "uncommitted review\n")
        fs.writeFileSync(path(".corvus/tasks/feature/reviews/pr2/untracked.json"), "untracked review\n")
        break
    }
    return fixture
  } catch (error) { fixture.cleanup(); throw error }
}

export function populateIgnoredTree(repo: FixtureRepository, ignoredFiles: number, trackedFiles: number): void {
  commitFiles(repo, { ".gitignore": "ignored/\n", ...Object.fromEntries(Array.from({ length: trackedFiles }, (_, i) => [`tracked/file-${String(i).padStart(4, "0")}.txt`, "tracked content\n"])) })
  const directory = join(repo.root, "ignored")
  fs.mkdirSync(directory)
  for (let i = 0; i < ignoredFiles; i++) fs.writeFileSync(join(directory, `cache-${i}.txt`), "ignored content\n")
}

export async function withLocalEnvironment<T>(env: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const previous = { ...process.env }
  for (const name of Object.keys(process.env)) delete process.env[name]
  Object.assign(process.env, env)
  try { return await fn() }
  finally { for (const name of Object.keys(process.env)) delete process.env[name]; Object.assign(process.env, previous) }
}

export function simulateConcurrentChanges(path: string): () => void {
  const mutable = require("node:fs") as typeof fs, open = mutable.openSync
  mutable.openSync = ((...args: Parameters<typeof fs.openSync>) => {
    const fd = open(...args)
    if (String(args[0]) === path) fs.chmodSync(path, fs.lstatSync(path).mode)
    return fd
  }) as typeof fs.openSync
  return () => { mutable.openSync = open }
}
