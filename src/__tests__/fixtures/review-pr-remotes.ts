import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type CommitHeader, type CommitReader } from "../../review-code-head"
import { type AcquireSource } from "../../review-evidence-acquire"
import { createGitRunner, type GitExec } from "../../review-git"
import { createRunArea, initEvidenceStore } from "../../review-run-area"
import {
  commitFiles, createBareRemote, createFixtureRepository, createRecordingGit, createShallowClone,
  hostileEnvironment, installHostileConfig, type FixtureRepository,
} from "./review-repo-preservation"

export const CREDENTIAL_SENTINEL = "credential-sentinel-never-disclose"
export const FETCH_URL = "https://github.com/example/project.git"
export type RemoteGraph = "linear" | "multiple-bases" | "unrelated"
export type RemoteFixture = {
  writer: FixtureRepository; remote: FixtureRepository; user: FixtureRepository
  head: string; codeHead: string; base: string; mergeBase: string; moved: string; reader: CommitReader
  moveRef(): void; deleteHead(): void; cleanup(): void
}

export function createPrRemoteFixture(graph: RemoteGraph = "linear", options: { allObjects?: boolean; shallow?: boolean; partial?: boolean; stateTip?: boolean } = {}): RemoteFixture {
  const writer = createFixtureRepository(), repositories: FixtureRepository[] = [writer]
  try {
    const root = writer.git(["rev-parse", "HEAD"]).toString().trim()
    const tree = writer.git(["rev-parse", "HEAD^{tree}"]).toString().trim()
    const commit = (subject: string, parents: string[]) => writer.git(["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", subject]).toString().trim()
    let base = root, head: string, mergeBase = root
    if (graph === "multiple-bases") {
      const left = commit("Left", [root]), right = commit("Right", [root])
      base = commit("Base merge", [left, right])
      head = commit("Head merge", [right, left])
      mergeBase = left
    } else if (graph === "unrelated") {
      base = root
      head = commit("Independent root", [])
    } else head = commitFiles(writer, { "file.txt": "changed\n" }, "Code change")
    const codeHead = head
    if (options.stateTip) head = commitFiles(writer, { ".corvus/reviews/pr1/state.json": "{}\n" }, "corvus(review-state): Save review")
    const moved = commit("Replacement head", [root])
    writer.git(["update-ref", "refs/heads/main", head])
    writer.git(["update-ref", "refs/heads/base", base])
    writer.git(["update-ref", "refs/heads/replacement", moved])
    const remote = createBareRemote(writer)
    repositories.push(remote)
    remote.git(["update-ref", "refs/pull/1/head", head])
    const user = options.shallow ? createShallowClone(writer) : createFixtureRepository({ initialCommit: false })
    repositories.push(user)
    if (!options.shallow) {
      user.git(["fetch", "--no-tags", remote.root, options.allObjects ? head : base])
      if (options.allObjects) user.git(["fetch", "--no-tags", remote.root, base])
      user.git(["checkout", "-B", "main", "FETCH_HEAD"])
    }
    if (options.partial) user.git(["config", "remote.origin.promisor", "true"])
    const commits = new Map<string, CommitHeader>(), paths = new Map<string, string[]>()
    for (const sha of writer.git(["rev-list", "--all", moved]).toString().trim().split("\n")) {
      const [oid, parents, subject] = writer.git(["show", "-s", "--format=%H%x00%P%x00%s", sha]).toString().trimEnd().split("\0")
      commits.set(sha, { sha: oid, parents: parents ? parents.split(" ") : [], subject })
      const names = writer.git(["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--root", sha]).toString()
      paths.set(sha, names ? names.slice(0, -1).split("\0") : [])
    }
    installHostileConfig(user)
    const reader: CommitReader = {
      async header(sha) { const commit = commits.get(sha); return commit ? { ok: true, commit } : { ok: false, reason: "objects-unavailable" } },
      async paths(sha) { const names = paths.get(sha); return names ? { ok: true, value: { paths: names, complete: true } } : { ok: false, reason: "objects-unavailable" } },
    }
    const moveRef = () => { remote.git(["update-ref", "refs/pull/1/head", moved]); remote.git(["update-ref", "refs/heads/main", moved]) }
    return {
      writer, remote, user, head, codeHead, base, mergeBase, moved, reader, moveRef,
      deleteHead() { moveRef(); remote.git(["reflog", "expire", "--expire=now", "--all"]); remote.git(["gc", "--prune=now"]) },
      cleanup() { for (const repo of repositories.toReversed()) repo.cleanup() },
    }
  } catch (error) { for (const repo of repositories.toReversed()) repo.cleanup(); throw error }
}

export type TransportMode = "normal" | "refuse-head" | "refuse-full" | "helper-unavailable" | "old-git" | "secret-stderr"

export async function createAcquisitionHarness(fixture: RemoteFixture, directory: string, options: { mode?: TransportMode; noLocal?: boolean } = {}) {
  mkdirSync(directory, { recursive: true })
  const recorder = createRecordingGit(join(directory, "recording"))
  writeFileSync(join(recorder.path, "gh"), "#!/bin/sh\nprintf '%s\\n' 'gh: credential helper unavailable' >&2\nexit 127\n", { mode: 0o755 })
  const env = { ...hostileEnvironment(fixture.user), ...recorder.env, XDG_CACHE_HOME: join(directory, "cache"), GIT_CREDENTIAL_SENTINEL: CREDENTIAL_SENTINEL }
  const productionCalls: { argv: string[]; envNames: string[] }[] = []
  let secretForwarded = false
  const exec: GitExec = async (argv, execution) => {
    productionCalls.push({ argv: [...argv], envNames: Object.keys(execution.env).sort() })
    secretForwarded ||= Object.values(execution.env).some(value => value?.includes(CREDENTIAL_SENTINEL))
    let forwarded = [...argv], input = execution.input
    const at = argv.indexOf("fetch")
    if (at >= 0) {
      const remoteAt = argv.indexOf(FETCH_URL)
      if (remoteAt < at) throw new Error("Unexpected transport URL")
      if (options.mode === "helper-unavailable") {
        forwarded = [...argv.slice(0, at), "credential", "fill"]
        input = Buffer.from("protocol=https\nhost=github.com\n\n")
      } else {
        const depth = argv.includes("--depth=1")
        const refused = options.mode === "refuse-full" && !depth
          || options.mode === "refuse-head" && argv.slice(remoteAt + 1).includes(fixture.head)
          || options.mode === "secret-stderr"
        forwarded[remoteAt] = refused ? join(directory, "absent.git") : fixture.remote.root
        forwarded.splice(at, 0, "-c", "protocol.file.allow=always")
      }
    }
    const result = spawnSync("git", forwarded, { cwd: execution.cwd, env: execution.env, input, timeout: execution.timeoutMs, maxBuffer: execution.maxBytes + 1024 * 1024 })
    if (result.error) throw result.error
    if (options.mode === "old-git" && argv.includes("--version")) return { code: 0, stdout: Buffer.from("git version 2.28.0\n"), stderr: "" }
    if (options.mode === "secret-stderr" && at >= 0) return { code: 128, stdout: Buffer.alloc(0), stderr: `fetch failed for https://${CREDENTIAL_SENTINEL}@github.com/example/project.git` }
    return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString() }
  }
  const runner = createGitRunner({ exec, env, timeoutMs: 60_000 })
  const source: AcquireSource = { commonDir: options.noLocal ? null : join(fixture.user.root, ".git"), fetchUrl: FETCH_URL }
  const area = createRunArea(fixture.user.root, "remote-acquisition", { env })
  const store = await initEvidenceStore(area, runner, source)
  return { runner, store, source, env, productionCalls, recorder, secretForwarded: () => secretForwarded }
}
